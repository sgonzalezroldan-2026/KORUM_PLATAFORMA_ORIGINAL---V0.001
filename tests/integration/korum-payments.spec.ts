import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkRefundsPayable } from "@/core/jobs/handlers/refund-checks";
import { calculateRealRevenueFromLedger } from "@/core/finance/bi-analytics.service";
import { loadBiFacts, loadGlobalRules } from "@/services/admin/bi-facts";
import { requestEntityExit } from "@/services/entity/entity-exit.service";
import { retryPendingInvoices } from "@/services/invoicing/invoice-retry";
import { serviceInvoicePendingKey } from "@/services/invoicing/korum-service-invoice";
import { resolveOpsAlertWithNote } from "@/services/admin/console-alerts.service";
import { loadUserActor } from "@/repositories/actor";
import {
  getAccountBalance,
  getTrialBalance,
} from "@/core/finance/ledger.service";
import {
  KORUM_SUPPORT_MAX_CENTS,
  serviceAmounts,
  serviceReference,
} from "@/core/finance/korum-payment-rules";
import { bpsOf } from "@/core/finance/money";
import type { KorumPrismaClient } from "@/lib/prisma";
import { loadGatewayRates } from "@/repositories/gateway-rates.repository";
import {
  TenantAccessError,
  type SessionActor,
} from "@/repositories/tenant-guard";
import { imposeBreachDebt } from "@/services/admin/entity-breach-debts.service";
import { adjustEntityDebt } from "@/services/admin/entity-debts-admin.service";
import { suspendEntity } from "@/services/admin/entity-standing.service";
import {
  CLOSED_ENTITY_WITHDRAW_EXPLANATION,
  loadKorumPaymentsForAdmin,
  loadServiceRequests,
  requestKorumService,
  ServiceRequestError,
  withdrawKorumService,
} from "@/services/admin/korum-services.service";
import { refundPendingDebtPaymentExcesses } from "@/services/debts/debt-payment-refunds";
import {
  loadDebtPaymentResult,
  settleSimulatedDebtPayment,
  startDebtPayment,
} from "@/services/debts/debt-payments";
import { closeOrganizationInTx } from "@/services/entity/entity-closure";
import { debtChargebackOf } from "@/repositories/console.repository";
import { loadKorumPaymentsPanel } from "@/services/korum-payments/korum-payments-view";
import { startKorumPayment } from "@/services/korum-payments/korum-payments";
import {
  formatBankDateTime,
  MockPaycometProvider,
} from "@/services/payments/mock-paycomet";
import { handlePaymentWebhook } from "@/services/payments/paycomet-webhook.service";
import {
  PaymentProviderError,
  type PaymentProvider,
} from "@/services/payments/payment-provider";
import {
  cifSequence,
  ensureCompanyAddress,
  INVOICING,
  QR_SECRET,
  restoreSettings,
  setIssuer,
  snapshotSettings,
  stubInvoicingEnv,
  type SettingsSnapshot,
} from "./invoice-support";
import {
  createInitiative,
  createOrganization,
  createTestClient,
  createUser,
  table,
  TEST_HMAC_SECRET,
  uniqueId,
  verifiedSuperadmin,
} from "./test-database";

/**
 * QA-PAY29 · Sprint 5.20c4 contra PostgreSQL real (N58 y N81; decisiones 198 y 232 a 235): pagar a KORUM desde el panel algo que no es una deuda.
 *
 * - **Aportación voluntaria de la entidad:** quien firma, con su segundo factor, de 5 € a 10.000 €; sin IVA ni factura, con su justificante; no se puede con la
 *   entidad suspendida, con la baja o el cierre abiertos ni debiendo algo. KORUM asume la comisión de PAYCOMET.
 * - **Servicio pedido por KORUM:** el Super-Admin lo pide desde la ficha 360º (base + 21 % encima); la entidad lo paga entero, con su factura completa `F1`. No es
 *   una deuda. Retirado o con la entidad cerrada, un cobro que llega se devuelve entero. Un contracargo lo deja otra vez pendiente, con su rectificativa `R1`.
 * - **N81:** un pago de «todas» las deudas baja solo las que se enseñaron al pagar; lo demás se devuelve.
 */

const secrets = {
  accountCode: "KORUMOCK",
  terminal: "1",
  password: "contraseña-de-integración-pagos-a-korum",
};
const HOUR = 3_600_000;
const CHARGEBACK_FEE = 1_200;
const ADDRESS = {
  fiscalAddress: "Carrer del Mar, 9",
  postalCode: "08003",
  city: "Barcelona",
};
const WITHDRAW =
  "Lo pedimos por error: el taller ya estaba incluido en el alta de la entidad.";
const BREACH =
  "La entidad usó el dinero de la excursión para otra cosa, según su propia acta de la junta.";
const nextCif = cifSequence(6_300_000);
const startedAt = new Date();
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let previousChargebackFee = 0;
const created: string[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  const config = await db.globalConfig.upsert({
    where: { id: "GLOBAL" },
    create: { id: "GLOBAL" },
    update: {},
  });
  previousChargebackFee = config.chargebackFeeCents;
  await db.globalConfig.update({
    where: { id: "GLOBAL" },
    data: { chargebackFeeCents: CHARGEBACK_FEE },
  });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({
    where: {
      status: "PENDING",
      OR: [
        { organizationId: { in: created } },
        {
          templateKey: { startsWith: "korum." },
          createdAt: { gte: startedAt },
        },
      ],
    },
  });
  await db.opsAlert.updateMany({
    where: { status: "OPEN", organizationId: { in: created } },
    data: { status: "RESOLVED", resolvedAt: new Date() },
  });
  await db.globalConfig.update({
    where: { id: "GLOBAL" },
    data: { chargebackFeeCents: previousChargebackFee },
  });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const actorFor = (
  userId: string,
  organizationId: string,
  role: "DIRECTOR" | "COSIGNER",
  secondFactor = true,
): Extract<SessionActor, { kind: "user" }> => ({
  kind: "user",
  userId,
  isSuperadmin: false,
  memberships: [{ organizationId, role }],
  secondFactor,
});
const deps = () => ({ db, provider: mock, hmacSecret: TEST_HMAC_SECRET });

/** Entidad verificada, con email general, CIF, domicilio fiscal y sus dos firmantes. */
async function team() {
  const organization = await createOrganization(db, {
    paycometSplitId: uniqueId("split"),
    kybStatus: "VERIFIED",
    generalEmail: `${uniqueId("general")}@pruebas.example`,
    cif: nextCif(),
    ...ADDRESS,
  });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({
    data: [
      {
        organizationId: organization.id,
        userId: director.id,
        role: "DIRECTOR",
      },
      {
        organizationId: organization.id,
        userId: cosigner.id,
        role: "COSIGNER",
      },
    ],
  });
  return {
    organization,
    director: actorFor(director.id, organization.id, "DIRECTOR"),
    cosigner: actorFor(cosigner.id, organization.id, "COSIGNER"),
  };
}

/** Empieza un pago a KORUM y devuelve su pedido (la página de pago simulada lo lleva en `pedido`). */
async function startKorum(
  actor: SessionActor,
  organizationId: string,
  payload: Record<string, unknown>,
) {
  const result = await startKorumPayment(deps(), actor, organizationId, {
    payload: { method: "CARD", ...payload },
    locale: "es",
    ip: "10.0.0.9",
  });
  expect(result.status).toBe("REDIRECT");
  const url = result.status === "REDIRECT" ? result.url : "";
  const order = /pedido=(KE[0-9A-F]{16})/.exec(url)?.[1];
  if (!order) throw new Error(`Sin pedido en ${url}`);
  return order;
}

/** El aviso de PAYCOMET, firmado, entregado al webhook de verdad, con la facturación encendida. */
async function notify(
  kind: "PAYMENT" | "REFUND" | "CHARGEBACK",
  order: string,
  amountCents: number,
  at = new Date(),
  withInvoicing = true,
) {
  const { rawBody, contentType } = mock.buildNotification({
    kind,
    order,
    amountCents,
    bankDateTime: formatBankDateTime(at),
  });
  return handlePaymentWebhook(db, mock, rawBody, contentType, at, {
    qrSecret: QR_SECRET,
    ...(withInvoicing ? { invoicing: INVOICING } : {}),
  });
}

type Entry = { account: string; direction: string; amountCents: number };
const linesOf = (entries: readonly Entry[]) =>
  Object.fromEntries(
    entries.map((entry) => [
      `${entry.direction}:${entry.account}`,
      entry.amountCents,
    ]),
  );
const paymentRow = (order: string) =>
  db.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } });
const journalOf = (
  order: string,
  kind:
    | "ENTITY_KORUM_PAYMENT"
    | "ENTITY_KORUM_PAYMENT_CHARGEBACK"
    | "ENTITY_DEBT_PAYMENT"
    | "ENTITY_DEBT_PAYMENT_REFUND"
    | "GATEWAY_FEE"
    | "CHARGEBACK_FEE",
) =>
  db.ledgerJournal.findMany({
    where: { paycometReference: order, kind },
    include: { entries: true },
  });
const revenueOf = async (
  account: "KORUM_REVENUE_ENTITY_SUPPORT" | "KORUM_REVENUE_SERVICES",
  organizationId: string,
) => (await getAccountBalance(db, account, { organizationId })).balanceCents;
const runRefunds = () =>
  refundPendingDebtPaymentExcesses(
    db,
    { provider: async () => mock, originalIp: async () => "10.0.0.1" },
    { now: new Date(), batchSize: 50, deadline: Date.now() + 60_000 },
  );

/** Una deuda de verdad (penalización por incumplimiento, sin factura), de `amountCents`. */
async function breachDebt(organizationId: string, amountCents: number) {
  const initiative = await createInitiative(db, organizationId, {
    status: "CLOSED",
    format: "BUDGET",
    goalCents: 100_000,
    raisedCents: 100_000,
    title: "Excursión a la granja escuela",
  });
  const { actor } = await verifiedSuperadmin(db, new Date(), "debt.breach");
  const imposed = await imposeBreachDebt(
    db,
    actor,
    organizationId,
    {
      initiativeId: initiative.id,
      reason: "OTHER_BREACH",
      amountCents,
      explanation: BREACH,
      knownDebts: 0,
    },
    new Date(),
    undefined,
    { invoicing: INVOICING },
  );
  return db.entityDebt.findUniqueOrThrow({ where: { id: imposed.debtId } });
}

async function service(
  organizationId: string,
  baseCents: number,
  concept = "Taller de formación para la junta directiva",
) {
  const { actor } = await verifiedSuperadmin(
    db,
    new Date(),
    "korum_service.request",
  );
  return {
    ...(await requestKorumService(db, actor, organizationId, {
      concept,
      baseCents,
    })),
    actor,
  };
}

describe("QA-PAY29 · la aportación voluntaria de la entidad", () => {
  it("quien firma la hace de 5 € a 10.000 €: sin IVA ni factura, con su justificante, la comisión de PAYCOMET a cargo de KORUM, y la consola la ve aparte", async () => {
    const { organization, director, cosigner } = await team();
    const start = (actor: SessionActor, payload: unknown) =>
      startKorumPayment(deps(), actor, organization.id, {
        payload,
        locale: "es",
        ip: null,
      });

    expect(
      await start(director, {
        purpose: "VOLUNTARY",
        amountCents: 499,
        method: "CARD",
      }),
    ).toEqual({ status: "REJECTED", reason: "BELOW_MINIMUM" });
    expect(
      await start(director, {
        purpose: "VOLUNTARY",
        amountCents: KORUM_SUPPORT_MAX_CENTS + 1,
        method: "CARD",
      }),
    ).toEqual({ status: "REJECTED", reason: "ABOVE_MAXIMUM" });
    expect(
      await start(director, {
        purpose: "VOLUNTARY",
        amountCents: 500,
        method: "PAYPAL",
      }),
    ).toEqual({ status: "REJECTED", reason: "INVALID_INPUT" });
    expect(
      await start(director, {
        purpose: "VOLUNTARY",
        amountCents: 500,
        method: "CARD",
        organizationId: "otra",
      }),
    ).toEqual({ status: "REJECTED", reason: "INVALID_INPUT" });
    // Otra entidad, el Super-Admin o quien no tiene el segundo factor no pagan aquí.
    const other = await team();
    await expect(
      start(other.director, {
        purpose: "VOLUNTARY",
        amountCents: 500,
        method: "CARD",
      }),
    ).rejects.toBeInstanceOf(TenantAccessError);
    const { admin } = await verifiedSuperadmin(db);
    await expect(
      start(
        {
          kind: "user",
          userId: admin.id,
          isSuperadmin: true,
          memberships: [],
          secondFactor: true,
        },
        { purpose: "VOLUNTARY", amountCents: 500, method: "CARD" },
      ),
    ).rejects.toBeInstanceOf(TenantAccessError);
    await expect(
      start(actorFor(cosigner.userId, organization.id, "COSIGNER", false), {
        purpose: "VOLUNTARY",
        amountCents: 500,
        method: "CARD",
      }),
    ).rejects.toBeInstanceOf(TenantAccessError);
    expect(
      await db.entityDebtPayment.count({
        where: { organizationId: organization.id },
      }),
    ).toBe(0);

    const order = await startKorum(cosigner, organization.id, {
      purpose: "VOLUNTARY",
      amountCents: 2_500,
      method: "BIZUM",
    });
    expect(await paymentRow(order)).toMatchObject({
      purpose: "VOLUNTARY",
      status: "PENDING",
      amountCents: 2_500,
      serviceRequestId: null,
      shownDebtIds: [],
      payerUserId: cosigner.userId,
    });
    // Un pago desde el panel cada vez, sea de lo que sea (también una deuda).
    expect(
      await start(director, {
        purpose: "VOLUNTARY",
        amountCents: 500,
        method: "CARD",
      }),
    ).toEqual({ status: "REJECTED", reason: "PAYMENT_IN_PROGRESS" });
    expect(
      await startDebtPayment(deps(), director, organization.id, {
        payload: { debtId: null, amountCents: 500, method: "CARD" },
        locale: "es",
        ip: null,
      }),
    ).toMatchObject({ status: "REJECTED" });
    expect(
      (await loadKorumPaymentsPanel(db, director, organization.id)).inProgress,
    ).toEqual({ order, amountCents: 2_500 });

    expect(await notify("PAYMENT", order, 2_500)).toMatchObject({
      status: 200,
      outcome: "PROCESSED",
    });
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({
      status: "COMPLETED",
      appliedCents: 2_500,
      excessCents: 0,
    });
    const [payin] = await journalOf(order, "ENTITY_KORUM_PAYMENT");
    expect(linesOf(payin!.entries)).toEqual({
      "DEBIT:PSP_CLEARING": 2_500,
      "CREDIT:KORUM_REVENUE_ENTITY_SUPPORT": 2_500,
    });
    expect(payin!.initiativeId).toBeNull();
    const rates = await loadGatewayRates(db, organization.id);
    const [gateway] = await journalOf(order, "GATEWAY_FEE");
    expect(linesOf(gateway!.entries)["DEBIT:GATEWAY_FEES_EXPENSE"]).toBe(
      bpsOf(2_500, rates.pctBps) + rates.fixedCents,
    );
    // Sin IVA ni factura.
    expect(
      await db.invoice.count({ where: { entityDebtPaymentId: payment.id } }),
    ).toBe(0);
    expect(
      await revenueOf("KORUM_REVENUE_ENTITY_SUPPORT", organization.id),
    ).toBe(2_500);
    // El justificante, a quienes firman y al email general; la auditoría dice qué fue.
    const notices = await db.outboxMessage.findMany({
      where: {
        organizationId: organization.id,
        templateKey: "korum.paymentReceived",
      },
    });
    expect(notices).toHaveLength(3);
    expect(notices.map((notice) => notice.toAddress)).toContain(
      organization.generalEmail,
    );
    for (const notice of notices)
      expect(notice.payloadJson).toMatchObject({
        order,
        purpose: "VOLUNTARY",
        amountCents: 2_500,
        appliedCents: 2_500,
        excessCents: 0,
      });
    expect(
      await db.auditLog.findFirstOrThrow({
        where: {
          action: "korum_payment.completed",
          targetId: String(payment.id),
        },
      }),
    ).toMatchObject({
      actorType: "WEBHOOK",
      metadataJson: expect.objectContaining({
        purpose: "VOLUNTARY",
        vatCents: 0,
      }),
    });
    // Un aviso repetido no ingresa dos veces.
    expect(await notify("PAYMENT", order, 2_500)).toMatchObject({
      status: 200,
    });
    expect(await journalOf(order, "ENTITY_KORUM_PAYMENT")).toHaveLength(1);

    expect(
      await loadDebtPaymentResult(db, cosigner, organization.id, order),
    ).toMatchObject({
      status: "COMPLETED",
      purpose: "VOLUNTARY",
      appliedCents: 2_500,
      serviceReference: null,
      invoice: null,
    });
    const view = await loadKorumPaymentsPanel(db, director, organization.id);
    expect(view).toMatchObject({
      inProgress: null,
      supportBlocked: null,
      services: [],
    });
    expect(view.payments).toEqual([
      expect.objectContaining({
        order,
        purpose: "VOLUNTARY",
        status: "COMPLETED",
        amountCents: 2_500,
        invoice: null,
      }),
    ]);
    await expect(
      loadKorumPaymentsPanel(db, other.director, organization.id),
    ).rejects.toBeInstanceOf(TenantAccessError);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it("no se aporta debiendo algo, con la entidad suspendida ni con la baja pedida; el contracargo deshace el ingreso y la consola lo ve", async () => {
    const { organization, director } = await team();
    const start = () =>
      startKorumPayment(deps(), director, organization.id, {
        payload: { purpose: "VOLUNTARY", amountCents: 1_000, method: "CARD" },
        locale: "es",
        ip: null,
      });

    const order = await startKorum(director, organization.id, {
      purpose: "VOLUNTARY",
      amountCents: 1_000,
    });
    await notify("PAYMENT", order, 1_000);
    const chargedBackAt = new Date();
    expect(
      await notify("CHARGEBACK", order, 1_000, chargedBackAt),
    ).toMatchObject({ status: 200, outcome: "PROCESSED" });
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({ status: "CHARGEBACK" });
    const [reversal] = await journalOf(
      order,
      "ENTITY_KORUM_PAYMENT_CHARGEBACK",
    );
    expect(linesOf(reversal!.entries)).toEqual({
      "DEBIT:KORUM_REVENUE_ENTITY_SUPPORT": 1_000,
      "CREDIT:PSP_CLEARING": 1_000,
    });
    expect(
      await revenueOf("KORUM_REVENUE_ENTITY_SUPPORT", organization.id),
    ).toBe(0);
    const [fee] = await journalOf(order, "CHARGEBACK_FEE");
    expect(linesOf(fee!.entries)["DEBIT:CHARGEBACK_FEES_EXPENSE"]).toBe(
      CHARGEBACK_FEE,
    );
    expect(
      await db.opsAlert.findFirstOrThrow({
        where: {
          type: "KORUM_PAYMENT_CHARGEBACK",
          targetId: String(payment.id),
          status: "OPEN",
        },
      }),
    ).toMatchObject({ severity: "WARNING", organizationId: organization.id });
    expect(
      await db.outboxMessage.count({
        where: {
          organizationId: organization.id,
          templateKey: "korum.paymentChargedBack",
        },
      }),
    ).toBe(3);
    expect(
      await db.entityDebt.count({ where: { organizationId: organization.id } }),
    ).toBe(0);
    expect(
      (await loadKorumPaymentsPanel(db, director, organization.id)).payments,
    ).toEqual([expect.objectContaining({ order, status: "CHARGEBACK" })]);

    // Con una deuda viva, primero va lo que se debe.
    const debt = await breachDebt(organization.id, 1_500);
    expect(await start()).toEqual({
      status: "REJECTED",
      reason: "SUPPORT_WITH_DEBT",
    });
    expect(
      (await loadKorumPaymentsPanel(db, director, organization.id))
        .supportBlocked,
    ).toBe("SUPPORT_WITH_DEBT");
    const debtOrder = await startDebtPayment(
      deps(),
      director,
      organization.id,
      {
        payload: { debtId: debt.id, amountCents: 1_500, method: "CARD" },
        locale: "es",
        ip: null,
      },
    );
    expect(debtOrder.status).toBe("REDIRECT");
    const settledOrder = /pedido=(KE[0-9A-F]{16})/.exec(
      debtOrder.status === "REDIRECT" ? debtOrder.url : "",
    )![1]!;
    expect(
      await settleSimulatedDebtPayment(db, mock, director, organization.id, {
        order: settledOrder,
        approve: true,
      }),
    ).toBe("SETTLED");
    expect(
      (await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } }))
        .settledAt,
    ).not.toBeNull();
    // Suspendida: tampoco.
    const { actor } = await verifiedSuperadmin(
      db,
      new Date(),
      "organization.suspend",
    );
    await suspendEntity(db, actor, {
      organizationId: organization.id,
      reason: "KYB_DOCUMENTS",
      facts:
        "La entidad no responde a los requerimientos de documentación de KORUM.",
    });
    expect(await start()).toEqual({
      status: "REJECTED",
      reason: "SUPPORT_SUSPENDED",
    });
  });
});

describe("QA-PAY29 · un servicio que KORUM pide", () => {
  it("el Super-Admin lo pide con su IVA encima; la entidad lo paga entero, con su factura completa; un contracargo lo deja pendiente con su rectificativa", async () => {
    const { organization, director } = await team();
    const amounts = serviceAmounts(12_345);
    const requested = await service(organization.id, 12_345);
    expect(requested).toMatchObject({
      reference: serviceReference(requested.id),
      totalCents: amounts.totalCents,
    });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: requested.id },
      }),
    ).toMatchObject({
      status: "OPEN",
      ...amounts,
      createdById: requested.actor.userId,
    });
    expect(
      await db.outboxMessage.count({
        where: {
          organizationId: organization.id,
          templateKey: "korum.serviceRequested",
        },
      }),
    ).toBe(3);
    expect(
      await db.auditLog.count({
        where: {
          action: "korum_service.requested",
          targetId: String(requested.id),
        },
      }),
    ).toBe(1);
    // No es una deuda: no nace ninguna, y la aportación voluntaria sigue abierta.
    expect(
      await db.entityDebt.count({ where: { organizationId: organization.id } }),
    ).toBe(0);
    expect(
      (await loadKorumPaymentsPanel(db, director, organization.id))
        .supportBlocked,
    ).toBeNull();

    // Validación, otra entidad y un segundo factor viejo.
    await expect(
      requestKorumService(db, requested.actor, organization.id, {
        concept: "ab",
        baseCents: 12_345,
      }),
    ).rejects.toMatchObject({ reason: "INVALID", fields: ["concept"] });
    await expect(
      requestKorumService(db, requested.actor, organization.id, {
        concept: "Taller",
        baseCents: 99,
      }),
    ).rejects.toMatchObject({ reason: "INVALID", fields: ["baseCents"] });
    await expect(
      requestKorumService(db, requested.actor, "no-existe", {
        concept: "Taller de formación",
        baseCents: 1_000,
      }),
    ).rejects.toMatchObject({ reason: "NOT_FOUND" });
    const { actor: stale } = await verifiedSuperadmin(
      db,
      new Date(Date.now() - 3 * HOUR),
      "korum_service.request",
    );
    await expect(
      requestKorumService(db, stale, organization.id, {
        concept: "Taller de formación",
        baseCents: 1_000,
      }),
    ).rejects.toThrow();
    const other = await team();
    expect(
      await startKorumPayment(deps(), other.director, other.organization.id, {
        payload: {
          purpose: "SERVICE",
          serviceRequestId: requested.id,
          method: "CARD",
        },
        locale: "es",
        ip: null,
      }),
    ).toEqual({ status: "REJECTED", reason: "NOT_FOUND" });

    const order = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: requested.id,
    });
    expect(await paymentRow(order)).toMatchObject({
      purpose: "SERVICE",
      serviceRequestId: requested.id,
      amountCents: amounts.totalCents,
    });
    expect(await notify("PAYMENT", order, amounts.totalCents)).toMatchObject({
      status: 200,
      outcome: "PROCESSED",
    });
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({
      status: "COMPLETED",
      appliedCents: amounts.totalCents,
      excessCents: 0,
    });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: requested.id },
      }),
    ).toMatchObject({ status: "PAID" });
    const [payin] = await journalOf(order, "ENTITY_KORUM_PAYMENT");
    expect(linesOf(payin!.entries)).toEqual({
      "DEBIT:PSP_CLEARING": amounts.totalCents,
      "CREDIT:KORUM_REVENUE_SERVICES": amounts.baseCents,
      "CREDIT:TAX_PAYABLE_VAT": amounts.vatCents,
    });
    // Su factura completa, a la entidad, con la base y la cuota del asiento.
    const invoice = await db.invoice.findFirstOrThrow({
      where: { entityDebtPaymentId: payment.id, invoiceType: "F1" },
      include: { lines: true },
    });
    expect(invoice.totalAmountCents).toBe(amounts.totalCents);
    expect(
      invoice.lines.map((line) => [
        line.baseAmountCents,
        line.taxAmountCents,
        line.totalAmountCents,
      ]),
    ).toEqual([[amounts.baseCents, amounts.vatCents, amounts.totalCents]]);
    for (const notice of await db.outboxMessage.findMany({
      where: {
        organizationId: organization.id,
        templateKey: "korum.paymentReceived",
      },
    }))
      expect(notice.payloadJson).toMatchObject({
        purpose: "SERVICE",
        invoiceIssued: true,
      });
    expect(
      await loadDebtPaymentResult(db, director, organization.id, order),
    ).toMatchObject({
      purpose: "SERVICE",
      serviceReference: serviceReference(requested.id),
      invoice: {
        id: invoice.id,
        number: invoice.invoiceNumber,
        rectified: false,
      },
    });
    // Ya pagado: ni se vuelve a pagar ni se retira.
    expect(
      await startKorumPayment(deps(), director, organization.id, {
        payload: {
          purpose: "SERVICE",
          serviceRequestId: requested.id,
          method: "CARD",
        },
        locale: "es",
        ip: null,
      }),
    ).toEqual({ status: "REJECTED", reason: "SERVICE_NOT_OPEN" });
    await expect(
      withdrawKorumService(db, requested.actor, organization.id, requested.id, {
        explanation: WITHDRAW,
      }),
    ).rejects.toMatchObject({ reason: "NOT_OPEN" });

    // El contracargo: KORUM deshace la base y la cuota, la factura se rectifica entera y el servicio vuelve a estar pendiente.
    expect(await notify("CHARGEBACK", order, amounts.totalCents)).toMatchObject(
      { status: 200, outcome: "PROCESSED" },
    );
    const [reversal] = await journalOf(
      order,
      "ENTITY_KORUM_PAYMENT_CHARGEBACK",
    );
    expect(linesOf(reversal!.entries)).toEqual({
      "DEBIT:KORUM_REVENUE_SERVICES": amounts.baseCents,
      "DEBIT:TAX_PAYABLE_VAT": amounts.vatCents,
      "CREDIT:PSP_CLEARING": amounts.totalCents,
    });
    const rectification = await db.invoice.findFirstOrThrow({
      where: { rectifiesInvoiceId: invoice.id },
    });
    expect(rectification).toMatchObject({
      invoiceType: "R1",
      totalAmountCents: -amounts.totalCents,
    });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: requested.id },
      }),
    ).toMatchObject({ status: "OPEN", paidAt: null });
    expect(
      await db.opsAlert.findFirstOrThrow({
        where: {
          type: "KORUM_PAYMENT_CHARGEBACK",
          targetId: String(payment.id),
        },
      }),
    ).toMatchObject({
      detailJson: expect.objectContaining({
        serviceReopened: true,
        invoice: "RECTIFIED",
      }),
    });
    expect(await revenueOf("KORUM_REVENUE_SERVICES", organization.id)).toBe(0);
    expect(
      await db.entityDebt.count({ where: { organizationId: organization.id } }),
    ).toBe(0);

    // Se puede volver a pagar, con otra factura.
    const again = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: requested.id,
    });
    await notify("PAYMENT", again, amounts.totalCents);
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: requested.id },
      }),
    ).toMatchObject({ status: "PAID" });
    expect(
      await db.invoice.count({
        where: {
          entityDebtPaymentId: (await paymentRow(again)).id,
          invoiceType: "F1",
        },
      }),
    ).toBe(1);
    expect(
      (await loadServiceRequests(db, organization.id)).map((row) => [
        row.reference,
        row.status,
        row.paymentPending,
        row.chargedBackOnClose,
      ]),
    ).toEqual([[serviceReference(requested.id), "PAID", false, false]]);
    // La consola ve los dos pagos: el devuelto por el banco y el bueno, con su factura.
    expect(
      (await loadKorumPaymentsForAdmin(db, organization.id)).map((row) => [
        row.order,
        row.purpose,
        row.status,
        row.serviceReference,
        row.invoiceNumber !== null,
      ]),
    ).toEqual([
      [again, "SERVICE", "COMPLETED", serviceReference(requested.id), true],
      [order, "SERVICE", "CHARGEBACK", serviceReference(requested.id), true],
    ]);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it("retirado mientras se paga, el cobro se devuelve entero; suspendida sí se paga; al cerrarse la entidad los pendientes se retiran solos", async () => {
    const { organization, director } = await team();
    const first = await service(organization.id, 5_000);
    const total = serviceAmounts(5_000).totalCents;
    const order = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: first.id,
    });
    expect((await loadServiceRequests(db, organization.id))[0]).toMatchObject({
      paymentPending: true,
    });
    await expect(
      withdrawKorumService(db, first.actor, organization.id, first.id, {
        explanation: "corto",
      }),
    ).rejects.toBeInstanceOf(ServiceRequestError);
    await withdrawKorumService(db, first.actor, organization.id, first.id, {
      explanation: WITHDRAW,
    });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({
      status: "WITHDRAWN",
      withdrawExplanation: WITHDRAW,
      withdrawnById: first.actor.userId,
    });
    expect(
      await db.outboxMessage.count({
        where: {
          organizationId: organization.id,
          templateKey: "korum.serviceWithdrawn",
        },
      }),
    ).toBe(3);

    // El cobro llega tarde: nada se ingresa, todo queda por devolver y la tarea lo devuelve entero.
    await notify("PAYMENT", order, total);
    const late = await paymentRow(order);
    expect(late).toMatchObject({
      status: "COMPLETED",
      appliedCents: 0,
      excessCents: total,
    });
    const [payin] = await journalOf(order, "ENTITY_KORUM_PAYMENT");
    expect(linesOf(payin!.entries)).toEqual({
      "DEBIT:PSP_CLEARING": total,
      "CREDIT:REFUNDS_PAYABLE": total,
    });
    expect(
      await db.invoice.count({ where: { entityDebtPaymentId: late.id } }),
    ).toBe(0);
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: "WITHDRAWN" });
    expect((await runRefunds()).refunded).toBe(1);
    expect((await paymentRow(order)).excessRefundedAt).not.toBeNull();
    const [refund] = await journalOf(order, "ENTITY_DEBT_PAYMENT_REFUND");
    expect(linesOf(refund!.entries)).toEqual({
      "DEBIT:REFUNDS_PAYABLE": total,
      "CREDIT:PSP_CLEARING": total,
    });
    expect(
      await db.auditLog.count({
        where: {
          action: "korum_payment.excess_refunded",
          targetId: String(late.id),
        },
      }),
    ).toBe(1);
    await checkRefundsPayable(db, new Date());
    expect(
      await db.opsAlert.count({
        where: {
          dedupeKey: `RECONCILIATION_MISMATCH:REFUNDS:${organization.id}`,
          status: "OPEN",
        },
      }),
    ).toBe(0);

    // Después, el banco lo devuelve por un contracargo: no se aplicó, así que no había factura ni nada que reabrir, y los textos lo dicen así.
    await notify("CHARGEBACK", order, total);
    expect(await paymentRow(order)).toMatchObject({ status: "CHARGEBACK" });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: "WITHDRAWN" });
    expect(
      await db.invoice.count({ where: { entityDebtPaymentId: late.id } }),
    ).toBe(0);
    const chargedBack = await db.outboxMessage.findMany({
      where: {
        organizationId: organization.id,
        templateKey: "korum.paymentChargedBack",
      },
      select: { payloadJson: true },
    });
    expect(chargedBack).toHaveLength(3);
    expect(chargedBack[0]!.payloadJson).toMatchObject({
      purpose: "SERVICE",
      applied: false,
      serviceReopened: false,
      invoice: "NONE",
    });
    const notApplied = await db.opsAlert.findFirstOrThrow({
      where: { type: "KORUM_PAYMENT_CHARGEBACK", targetId: String(late.id) },
    });
    expect(
      debtChargebackOf(notApplied.type, notApplied.detailJson)?.korumPayment,
    ).toMatchObject({ outcome: "SERVICE_NOT_APPLIED", serviceReopened: false });
    expect(
      (await loadKorumPaymentsPanel(db, director, organization.id)).payments,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order,
          status: "CHARGEBACK",
          appliedCents: 0,
          invoice: null,
        }),
      ]),
    );

    // Suspendida, un servicio se puede pagar (es cumplir lo pedido), pero no aportar.
    const second = await service(organization.id, 2_000);
    const { actor } = await verifiedSuperadmin(
      db,
      new Date(),
      "organization.suspend",
    );
    await suspendEntity(db, actor, {
      organizationId: organization.id,
      reason: "KYB_DOCUMENTS",
      facts:
        "La entidad no responde a los requerimientos de documentación de KORUM.",
    });
    const paid = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: second.id,
    });
    await notify("PAYMENT", paid, serviceAmounts(2_000).totalCents);
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: second.id },
      }),
    ).toMatchObject({ status: "PAID" });

    // Al cerrarse, el que quedaba pendiente se retira solo, sin persona; a una entidad cerrada no se le piden más.
    const third = await service(organization.id, 3_000);
    await db.$transaction(
      (tx) =>
        closeOrganizationInTx(
          tx as unknown as KorumPrismaClient,
          organization.id,
          new Date(),
        ),
      { timeout: 60_000 },
    );
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: third.id },
      }),
    ).toMatchObject({
      status: "WITHDRAWN",
      withdrawnById: null,
      withdrawExplanation: CLOSED_ENTITY_WITHDRAW_EXPLANATION,
    });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: second.id },
      }),
    ).toMatchObject({ status: "PAID" });
    await expect(
      requestKorumService(db, third.actor, organization.id, {
        concept: "Otro taller de formación",
        baseCents: 1_000,
      }),
    ).rejects.toMatchObject({ reason: "ARCHIVED" });
  });

  it("la base de datos lo vigila: un servicio no se edita ni se borra, no se da por pagado sin su cobro y un pago no cita otro importe ni otra entidad", async () => {
    const { organization, director } = await team();
    const requested = await service(organization.id, 1_000);
    await expect(
      db.korumServiceRequest.update({
        where: { id: requested.id },
        data: { concept: "Otro concepto distinto" },
      }),
    ).rejects.toThrow(/no se edita/);
    await expect(
      db.korumServiceRequest.update({
        where: { id: requested.id },
        data: { status: "PAID", paidAt: new Date() },
      }),
    ).rejects.toThrow(/solo con su pago cobrado/);
    await expect(
      db.korumServiceRequest.delete({ where: { id: requested.id } }),
    ).rejects.toThrow(/no se borra/);
    await expect(
      db.korumServiceRequest.create({
        data: {
          organizationId: organization.id,
          concept: "Taller pagado de antemano",
          ...serviceAmounts(1_000),
          status: "PAID",
        },
      }),
    ).rejects.toThrow(/nace pendiente/);
    await expect(
      db.korumServiceRequest.create({
        data: {
          organizationId: organization.id,
          concept: "Taller con IVA mal",
          baseCents: 1_000,
          vatCents: 200,
          totalCents: 1_200,
        },
      }),
    ).rejects.toThrow();
    const base = {
      organizationId: organization.id,
      paymentMethod: "CARD" as const,
      payerUserId: director.userId,
      locale: "es" as const,
    };
    await expect(
      db.entityDebtPayment.create({
        data: {
          ...base,
          purpose: "SERVICE",
          serviceRequestId: requested.id,
          paycometOrder: `KE${uniqueId("x").slice(-16).toUpperCase().padStart(16, "0")}`,
          amountCents: 1_000,
        },
      }),
    ).rejects.toThrow(/servicio pendiente/);
    const other = await team();
    await expect(
      db.entityDebtPayment.create({
        data: {
          ...base,
          organizationId: other.organization.id,
          purpose: "SERVICE",
          serviceRequestId: requested.id,
          paycometOrder: "KE00000000000000A1",
          amountCents: serviceAmounts(1_000).totalCents,
        },
      }),
    ).rejects.toThrow(/servicio pendiente/);
    await expect(
      db.entityDebtPayment.create({
        data: {
          ...base,
          purpose: "VOLUNTARY",
          paycometOrder: "KE00000000000000A2",
          amountCents: 499,
        },
      }),
    ).rejects.toThrow(/5 € a 10.000 €/);
    const order = await startKorum(director, organization.id, {
      purpose: "VOLUNTARY",
      amountCents: 600,
    });
    await expect(
      db.entityDebtPayment.update({
        where: { paycometOrder: order },
        data: { purpose: "DEBT" },
      }),
    ).rejects.toThrow(/no cambia/);
    // Solo el pago de un servicio puede tener su factura emitida fuera de la plataforma.
    await expect(
      db.entityDebtPayment.update({
        where: { paycometOrder: order },
        data: { invoiceOutsideAt: new Date() },
      }),
    ).rejects.toThrow(/invoice_outside_check/);
    // Un pago que no es de deudas no mueve ninguna, aunque tenga lo cobrado para ello.
    await notify("PAYMENT", order, 600);
    const [support] = await journalOf(order, "ENTITY_KORUM_PAYMENT");
    const debt = await breachDebt(organization.id, 1_000);
    await expect(
      db.entityDebtMovement.create({
        data: {
          debtId: debt.id,
          organizationId: organization.id,
          debtPaymentId: (await paymentRow(order)).id,
          kind: "PANEL_PAYMENT",
          amountCents: 100,
          journalId: support!.id,
        },
      }),
    ).rejects.toThrow(/no es de deudas/);
  });
});

describe("QA-PAY29 · N81: un pago de «todas» las deudas baja solo las que se enseñaron", () => {
  it("una deuda que nace mientras se confirma el pago no se paga con él: lo que sobra se devuelve entero", async () => {
    const { organization, director } = await team();
    const shown = await breachDebt(organization.id, 2_000);
    const result = await startDebtPayment(deps(), director, organization.id, {
      payload: {
        debtId: null,
        amountCents: 2_000,
        method: "CARD",
        shownDebtIds: [shown.id],
      },
      locale: "es",
      ip: null,
    });
    const order = /pedido=(KE[0-9A-F]{16})/.exec(
      result.status === "REDIRECT" ? result.url : "",
    )![1]!;
    expect((await paymentRow(order)).shownDebtIds).toEqual([shown.id]);
    // Mientras PAYCOMET confirma, KORUM rebaja la enseñada y nace otra, más antigua en el orden de pago no: la nueva no se toca.
    const born = await breachDebt(organization.id, 3_000);
    const { actor } = await verifiedSuperadmin(db, new Date(), "debt.adjust");
    await adjustEntityDebt(db, actor, shown.id, {
      action: "REDUCE",
      reason: "UNPAID_WRITE_OFF",
      amountCents: 500,
      expectedOutstandingCents: 2_000,
      explanation:
        "Acordado con la Presidencia de la entidad tras revisar la penalización.",
    });

    await notify("PAYMENT", order, 2_000);
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({
      status: "COMPLETED",
      appliedCents: 1_500,
      excessCents: 500,
    });
    expect(
      await db.entityDebt.findUniqueOrThrow({ where: { id: shown.id } }),
    ).toMatchObject({ outstandingCents: 0 });
    expect(
      await db.entityDebt.findUniqueOrThrow({ where: { id: born.id } }),
    ).toMatchObject({ outstandingCents: 3_000 });
    expect(
      await db.entityDebtMovement.findMany({
        where: { debtPaymentId: payment.id },
        select: { debtId: true, amountCents: true },
      }),
    ).toEqual([{ debtId: shown.id, amountCents: 1_500 }]);
    const [payin] = await journalOf(order, "ENTITY_DEBT_PAYMENT");
    expect(linesOf(payin!.entries)).toMatchObject({
      "DEBIT:PSP_CLEARING": 2_000,
      "CREDIT:REFUNDS_PAYABLE": 500,
    });
    expect((await runRefunds()).refunded).toBe(1);
    expect(
      await startDebtPayment(deps(), director, organization.id, {
        payload: {
          debtId: null,
          amountCents: 3_000,
          method: "CARD",
          shownDebtIds: [shown.id],
        },
        locale: "es",
        ip: null,
      }),
    ).toEqual({ status: "REJECTED", reason: "DEBTS_CHANGED" });
    // La base tampoco deja mover con este pago una deuda que no enseñaba. La guarda general salta antes (el pago ya aplicó todo lo
    // que cobró): se apaga dentro de una transacción que se deshace, para ver que la de N81 lo impide por sí sola.
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `ALTER TABLE ${table("EntityDebtMovement")} DISABLE TRIGGER "EntityDebtMovement_guard"`,
        );
        await tx.entityDebtMovement.create({
          data: {
            debtId: born.id,
            organizationId: organization.id,
            debtPaymentId: payment.id,
            kind: "PANEL_PAYMENT",
            amountCents: 100,
            journalId: payin!.id,
          },
        });
      }),
    ).rejects.toThrow(/no enseñaba la deuda/);
    expect(
      await db.entityDebt.findUniqueOrThrow({ where: { id: born.id } }),
    ).toMatchObject({ outstandingCents: 3_000 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe("QA-PAY29 · la factura nunca frena el cobro, el BI, la baja y el cierre", () => {
  const invoicesOf = async (order: string) =>
    db.invoice.findMany({
      where: { entityDebtPaymentId: (await paymentRow(order)).id },
      select: { invoiceType: true, totalAmountCents: true },
      orderBy: { id: "asc" },
    });
  const alertOf = (dedupeKey: string) =>
    db.opsAlert.findUnique({ where: { dedupeKey } });

  it("sin los datos del emisor el servicio se cobra igual y el reintento emite su factura; si el banco lo devuelve antes de facturarlo, no se emite nada", async () => {
    const { organization, director } = await team();
    const first = await service(organization.id, 1_000);
    const order = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: first.id,
    });
    await notify("PAYMENT", order, first.totalCents, new Date(), false);
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({
      status: "COMPLETED",
      appliedCents: first.totalCents,
    });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: "PAID" });
    expect(await invoicesOf(order)).toEqual([]);
    expect(await alertOf(serviceInvoicePendingKey(payment.id))).toMatchObject({
      type: "INVOICE_PENDING",
      status: "OPEN",
      organizationId: organization.id,
      targetType: "EntityDebtPayment",
    });
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await invoicesOf(order)).toEqual([
      { invoiceType: "F1", totalAmountCents: first.totalCents },
    ]);
    expect(await alertOf(serviceInvoicePendingKey(payment.id))).toMatchObject({
      status: "RESOLVED",
    });

    // Cobrado y devuelto por el banco antes de poder facturarlo: ni factura ni rectificativa, y el servicio vuelve a estar pendiente; los textos lo dicen.
    const second = await service(organization.id, 2_000);
    const other = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: second.id,
    });
    await notify("PAYMENT", other, second.totalCents, new Date(), false);
    await notify("CHARGEBACK", other, second.totalCents, new Date(), false);
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await invoicesOf(other)).toEqual([]);
    expect(
      await alertOf(serviceInvoicePendingKey((await paymentRow(other)).id)),
    ).toMatchObject({ status: "RESOLVED" });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: second.id },
      }),
    ).toMatchObject({ status: "OPEN" });
    expect(await revenueOf("KORUM_REVENUE_SERVICES", organization.id)).toBe(
      1_000,
    );
    const noInvoice = await db.outboxMessage.findFirstOrThrow({
      where: {
        organizationId: organization.id,
        templateKey: "korum.paymentChargedBack",
      },
      select: { payloadJson: true },
    });
    expect(noInvoice.payloadJson).toMatchObject({
      applied: true,
      serviceReopened: true,
      invoice: "NONE",
    });
    const alert = await db.opsAlert.findFirstOrThrow({
      where: {
        type: "KORUM_PAYMENT_CHARGEBACK",
        targetId: String((await paymentRow(other)).id),
      },
    });
    expect(
      debtChargebackOf(alert.type, alert.detailJson)?.korumPayment?.outcome,
    ).toBe("SERVICE_NO_INVOICE");

    // Facturado y devuelto por el banco cuando la rectificativa no se puede emitir: el panel, el resultado, el email y la consola dicen que se anulará; el
    // reintento la emite y entonces dicen que quedó anulada.
    const third = await service(organization.id, 3_000);
    const late = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: third.id,
    });
    await notify("PAYMENT", late, third.totalCents);
    await notify("CHARGEBACK", late, third.totalCents, new Date(), false);
    expect(await invoicesOf(late)).toEqual([
      { invoiceType: "F1", totalAmountCents: third.totalCents },
    ]);
    expect(
      await loadDebtPaymentResult(db, director, organization.id, late),
    ).toMatchObject({ status: "CHARGEBACK", invoice: { rectified: false } });
    const pendingNotice = await db.outboxMessage.findFirstOrThrow({
      where: {
        organizationId: organization.id,
        templateKey: "korum.paymentChargedBack",
      },
      orderBy: { id: "desc" },
      select: { payloadJson: true },
    });
    expect(pendingNotice.payloadJson).toMatchObject({
      applied: true,
      serviceReopened: true,
      invoice: "PENDING",
    });
    const lateAlert = await db.opsAlert.findFirstOrThrow({
      where: {
        type: "KORUM_PAYMENT_CHARGEBACK",
        targetId: String((await paymentRow(late)).id),
      },
    });
    expect(
      debtChargebackOf(lateAlert.type, lateAlert.detailJson)?.korumPayment
        ?.outcome,
    ).toBe("SERVICE_RECTIFY_PENDING");
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await invoicesOf(late)).toEqual([
      { invoiceType: "F1", totalAmountCents: third.totalCents },
      { invoiceType: "R1", totalAmountCents: -third.totalCents },
    ]);
    expect(
      await loadDebtPaymentResult(db, director, organization.id, late),
    ).toMatchObject({ invoice: { rectified: true } });
    // La alerta del contracargo ya no dice que la rectificativa está pendiente.
    const lateAlertAfter = await db.opsAlert.findUniqueOrThrow({
      where: { id: lateAlert.id },
    });
    expect(
      debtChargebackOf(lateAlertAfter.type, lateAlertAfter.detailJson)
        ?.korumPayment?.outcome,
    ).toBe("SERVICE");
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it("una factura emitida fuera de la plataforma (alerta cerrada con nota) se anula también fuera: el panel, el resultado, el email y la consola lo dicen", async () => {
    const { organization, director } = await team();
    await db.organization.update({
      where: { id: organization.id },
      data: { cif: null },
    });
    const request = await service(organization.id, 1_500);
    const order = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: request.id,
    });
    await notify("PAYMENT", order, request.totalCents);
    const payment = await paymentRow(order);
    const pendingAlert = await alertOf(serviceInvoicePendingKey(payment.id));
    expect(pendingAlert).toMatchObject({
      status: "OPEN",
      detailJson: { reason: "RECIPIENT_TAX_ID" },
    });
    // Mientras está pendiente, «en camino»; el Super-Admin la emite fuera y cierra la alerta con su nota.
    expect(
      await loadDebtPaymentResult(db, director, organization.id, order),
    ).toMatchObject({ invoice: null, invoiceOutside: false });
    const superadmin = await createUser(db, {
      isSuperadmin: true,
      twoFactorEnabled: true,
    });
    const admin = await loadUserActor(
      db,
      superadmin.id,
      { ipHash: "hash-de-ip" },
      { secondFactor: true },
    );
    expect(
      await resolveOpsAlertWithNote(db, admin, {
        alertId: pendingAlert!.id,
        note: "Factura emitida fuera con el CIF que nos envió la entidad",
      }),
    ).toEqual({ status: "RESOLVED" });
    expect((await paymentRow(order)).invoiceOutsideAt).not.toBeNull();
    // La base no deja quitarla ni ponerla en otro pago que el de un servicio.
    await expect(
      db.entityDebtPayment.update({
        where: { id: payment.id },
        data: { invoiceOutsideAt: null },
      }),
    ).rejects.toThrow(/emitida fuera de la plataforma/);
    // La marca vive en el pago: la alerta cerrada se borra a los 12 meses (tabla de plazos §3.10) y nada cambia.
    await db.opsAlert.delete({ where: { id: pendingAlert!.id } });
    expect(
      await loadDebtPaymentResult(db, director, organization.id, order),
    ).toMatchObject({ invoice: null, invoiceOutside: true });
    expect(
      (
        await loadKorumPaymentsPanel(db, director, organization.id)
      ).payments.find((row) => row.order === order),
    ).toMatchObject({ invoice: null, invoiceOutside: true });

    await notify("CHARGEBACK", order, request.totalCents);
    expect(await invoicesOf(order)).toEqual([]);
    // No se vuelve a abrir una factura pendiente: no hay nada que emitir en la plataforma.
    expect(await alertOf(serviceInvoicePendingKey(payment.id))).toBeNull();
    const notice = await db.outboxMessage.findFirstOrThrow({
      where: {
        organizationId: organization.id,
        templateKey: "korum.paymentChargedBack",
      },
      select: { payloadJson: true },
    });
    expect(notice.payloadJson).toMatchObject({
      applied: true,
      invoice: "OUTSIDE",
    });
    const alert = await db.opsAlert.findFirstOrThrow({
      where: { type: "KORUM_PAYMENT_CHARGEBACK", targetId: String(payment.id) },
    });
    expect(
      debtChargebackOf(alert.type, alert.detailJson)?.korumPayment?.outcome,
    ).toBe("SERVICE_INVOICE_OUTSIDE");
    expect(
      await loadDebtPaymentResult(db, director, organization.id, order),
    ).toMatchObject({ status: "CHARGEBACK", invoice: null, invoiceOutside: true });

    // Con la factura en la plataforma, la rectificativa del contracargo que no se puede emitir (otro NIF emisor) y que el Super-Admin emite fuera: al cerrar su
    // alerta con nota, la del contracargo deja de decir que está pendiente.
    await db.organization.update({
      where: { id: organization.id },
      data: { cif: nextCif() },
    });
    const second = await service(organization.id, 2_500);
    const invoiced = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: second.id,
    });
    await notify("PAYMENT", invoiced, second.totalCents);
    await notify("CHARGEBACK", invoiced, second.totalCents, new Date(), false);
    const invoicedPayment = await paymentRow(invoiced);
    const rectifyAlert = await alertOf(
      serviceInvoicePendingKey(invoicedPayment.id),
    );
    expect(rectifyAlert).toMatchObject({ status: "OPEN" });
    await db.opsAlert.update({
      where: { id: rectifyAlert!.id },
      data: {
        detailJson: {
          ...(rectifyAlert!.detailJson as Record<string, number | string>),
          reason: "ISSUER_CHANGED",
        },
      },
    });
    const chargebackAlert = async () =>
      db.opsAlert.findFirstOrThrow({
        where: {
          type: "KORUM_PAYMENT_CHARGEBACK",
          targetId: String(invoicedPayment.id),
        },
      });
    const before = await chargebackAlert();
    expect(
      debtChargebackOf(before.type, before.detailJson)?.korumPayment?.outcome,
    ).toBe("SERVICE_RECTIFY_PENDING");
    expect(
      await resolveOpsAlertWithNote(db, admin, {
        alertId: rectifyAlert!.id,
        note: "Rectificativa emitida fuera con el NIF de la factura original",
      }),
    ).toEqual({ status: "RESOLVED" });
    const after = await chargebackAlert();
    expect(
      debtChargebackOf(after.type, after.detailJson)?.korumPayment?.outcome,
    ).toBe("SERVICE_INVOICE_OUTSIDE");
    expect(
      await loadDebtPaymentResult(db, director, organization.id, invoiced),
    ).toMatchObject({ invoice: { rectified: true } });
    // Un reintento que leyó la alerta abierta antes del cierre con nota, ya con los datos del emisor: no emite otra rectificativa ni la vuelve a abrir.
    await db.opsAlert.update({
      where: { id: rectifyAlert!.id },
      data: { status: "OPEN", resolvedAt: null },
    });
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await invoicesOf(invoiced)).toEqual([
      { invoiceType: "F1", totalAmountCents: second.totalCents },
    ]);
    expect(await alertOf(rectifyAlert!.dedupeKey)).toMatchObject({
      status: "RESOLVED",
    });
    const afterRetry = await chargebackAlert();
    expect(
      debtChargebackOf(afterRetry.type, afterRetry.detailJson)?.korumPayment
        ?.outcome,
    ).toBe("SERVICE_INVOICE_OUTSIDE");
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it("el BI los suma al neto fuera de las seis fuentes: la aportación entera y la base del servicio, con la comisión de PAYCOMET y el contracargo como costes", async () => {
    const { organization, director } = await team();
    const support = await startKorum(director, organization.id, {
      purpose: "VOLUNTARY",
      amountCents: 1_000,
    });
    await notify("PAYMENT", support, 1_000);
    const requested = await service(organization.id, 2_000);
    const paid = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: requested.id,
    });
    await notify("PAYMENT", paid, requested.totalCents);
    const entity = async () =>
      calculateRealRevenueFromLedger(
        (
          await loadBiFacts(db, await loadGlobalRules(db))
        ).ledgerBalancesByOrganization.get(organization.id) ?? [],
      );
    const gatewayOf = async (order: string) =>
      linesOf((await journalOf(order, "GATEWAY_FEE"))[0]!.entries)[
        "DEBIT:GATEWAY_FEES_EXPENSE"
      ] ?? 0;
    const gateway = (await gatewayOf(support)) + (await gatewayOf(paid));
    expect(gateway).toBeGreaterThan(0);
    const before = await entity();
    expect(before).toMatchObject({
      sourcesTotalCents: 0,
      entityPaymentsCents: 3_000,
      penaltiesCents: 0,
      gatewayNetCostCents: gateway,
      netRevenueCents: 3_000 - gateway,
    });

    await notify("CHARGEBACK", support, 1_000);
    const after = await entity();
    expect(after).toMatchObject({
      entityPaymentsCents: 2_000,
      chargebackLossesCents: CHARGEBACK_FEE,
      netRevenueCents: 2_000 - gateway - CHARGEBACK_FEE,
    });
    expect(
      after.sourcesTotalCents -
        after.gatewayNetCostCents -
        after.autoBoostExpenseCents -
        after.chargebackLossesCents -
        after.refundFeesCents -
        after.debtWriteOffsCents +
        after.penaltiesCents +
        after.entityPaymentsCents,
    ).toBe(after.netRevenueCents);
  });

  it("con la baja pedida no se aporta, pero un servicio pedido sí se paga", async () => {
    const { organization, director } = await team();
    await requestEntityExit(
      db,
      director,
      organization.id,
      { confirm: true },
      { secondFactorFresh: true },
    );
    expect(
      await startKorumPayment(deps(), director, organization.id, {
        payload: { purpose: "VOLUNTARY", amountCents: 1_000, method: "CARD" },
        locale: "es",
        ip: null,
      }),
    ).toEqual({ status: "REJECTED", reason: "SUPPORT_LEAVING" });
    expect(
      (await loadKorumPaymentsPanel(db, director, organization.id))
        .supportBlocked,
    ).toBe("SUPPORT_LEAVING");
    const requested = await service(organization.id, 1_000);
    const order = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: requested.id,
    });
    await notify("PAYMENT", order, requested.totalCents);
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: requested.id },
      }),
    ).toMatchObject({ status: "PAID" });
  });

  it("con la entidad ya cerrada, un cobro que llega se devuelve entero y el contracargo de un servicio pagado no lo reabre ni crea una deuda", async () => {
    const { organization, director } = await team();
    const requested = await service(organization.id, 1_000);
    const paid = await startKorum(director, organization.id, {
      purpose: "SERVICE",
      serviceRequestId: requested.id,
    });
    await notify("PAYMENT", paid, requested.totalCents);
    const late = await startKorum(director, organization.id, {
      purpose: "VOLUNTARY",
      amountCents: 1_000,
    });
    await db.$transaction(
      (tx) =>
        closeOrganizationInTx(
          tx as unknown as KorumPrismaClient,
          organization.id,
          new Date(),
        ),
      { timeout: 60_000 },
    );

    await notify("PAYMENT", late, 1_000);
    expect(await paymentRow(late)).toMatchObject({
      status: "COMPLETED",
      appliedCents: 0,
      excessCents: 1_000,
    });
    const [payin] = await journalOf(late, "ENTITY_KORUM_PAYMENT");
    expect(linesOf(payin!.entries)).toEqual({
      "DEBIT:PSP_CLEARING": 1_000,
      "CREDIT:REFUNDS_PAYABLE": 1_000,
    });
    expect(
      await revenueOf("KORUM_REVENUE_ENTITY_SUPPORT", organization.id),
    ).toBe(0);
    expect((await runRefunds()).refunded).toBeGreaterThanOrEqual(1);
    expect((await paymentRow(late)).excessRefundedAt).not.toBeNull();

    await notify("CHARGEBACK", paid, requested.totalCents);
    expect(await paymentRow(paid)).toMatchObject({ status: "CHARGEBACK" });
    expect(
      await db.korumServiceRequest.findUniqueOrThrow({
        where: { id: requested.id },
      }),
    ).toMatchObject({ status: "PAID" });
    // La ficha 360º lo dice: pagado, pero su cobro se devolvió con la entidad ya cerrada.
    expect(
      (await loadServiceRequests(db, organization.id)).find(
        (row) => row.id === requested.id,
      ),
    ).toMatchObject({ status: "PAID", chargedBackOnClose: true });
    expect(await revenueOf("KORUM_REVENUE_SERVICES", organization.id)).toBe(0);
    expect(await invoicesOf(paid)).toEqual([
      { invoiceType: "F1", totalAmountCents: requested.totalCents },
      { invoiceType: "R1", totalAmountCents: -requested.totalCents },
    ]);
    expect(
      await db.entityDebt.count({ where: { organizationId: organization.id } }),
    ).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it("contracargo de un cobro que no se aplicó: con lo que sobra aún por devolver se cancela; con la devolución ya pedida y sin respuesta, si PAYCOMET la hizo, la pierde KORUM", async () => {
    const { organization, director } = await team();
    /** Un servicio retirado mientras se paga: su cobro no se aplica y queda entero por devolver. */
    async function notApplied(baseCents: number) {
      const requested = await service(organization.id, baseCents);
      const order = await startKorum(director, organization.id, {
        purpose: "SERVICE",
        serviceRequestId: requested.id,
      });
      await withdrawKorumService(
        db,
        requested.actor,
        organization.id,
        requested.id,
        { explanation: WITHDRAW },
      );
      await notify("PAYMENT", order, requested.totalCents);
      expect(await paymentRow(order)).toMatchObject({
        status: "COMPLETED",
        appliedCents: 0,
        excessCents: requested.totalCents,
      });
      return { order, total: requested.totalCents };
    }
    const chargebackAlert = async (order: string) =>
      db.opsAlert.findFirstOrThrow({
        where: {
          type: "KORUM_PAYMENT_CHARGEBACK",
          targetId: String((await paymentRow(order)).id),
        },
      });

    // (a) Llega el contracargo antes de devolverlo: lo que quedaba por devolver se cancela y la tarea ya no lo pide.
    const pending = await notApplied(1_000);
    await notify("CHARGEBACK", pending.order, pending.total);
    const cancelled = await paymentRow(pending.order);
    expect(cancelled).toMatchObject({ status: "CHARGEBACK" });
    expect(cancelled.excessCancelledAt).not.toBeNull();
    expect(cancelled.excessRefundedAt).toBeNull();
    const [reversal] = await journalOf(
      pending.order,
      "ENTITY_KORUM_PAYMENT_CHARGEBACK",
    );
    expect(linesOf(reversal!.entries)).toEqual({
      "DEBIT:REFUNDS_PAYABLE": pending.total,
      "CREDIT:PSP_CLEARING": pending.total,
    });
    expect((await chargebackAlert(pending.order)).severity).toBe("WARNING");
    await runRefunds();
    expect((await paymentRow(pending.order)).excessRefundedAt).toBeNull();
    expect(
      await db.ledgerJournal.count({
        where: {
          paycometReference: pending.order,
          kind: "ENTITY_DEBT_PAYMENT_REFUND",
        },
      }),
    ).toBe(0);

    // (b) La devolución se pide, se corta la conexión y, sin saber si se hizo, llega el contracargo: la reserva se queda y la alerta sale en rojo.
    const inFlight = await notApplied(2_000);
    const cut: PaymentProvider = Object.assign(
      Object.create(mock) as PaymentProvider,
      {
        refund: async () => {
          throw new PaymentProviderError(
            "Conexión cortada",
            "MOCK_TIMEOUT",
            true,
          );
        },
      },
    );
    expect(
      await refundPendingDebtPaymentExcesses(
        db,
        { provider: async () => cut, originalIp: async () => "10.0.0.1" },
        { now: new Date(), batchSize: 50, deadline: Date.now() + 60_000 },
      ),
    ).toMatchObject({ unknown: 1 });
    await notify("CHARGEBACK", inFlight.order, inFlight.total);
    const reserved = await paymentRow(inFlight.order);
    expect(reserved.excessCancelledAt).not.toBeNull();
    expect(reserved.refundSendingAt).not.toBeNull();
    expect(await chargebackAlert(inFlight.order)).toMatchObject({
      severity: "CRITICAL",
      detailJson: expect.objectContaining({ refundInFlight: true }),
    });
    // PAYCOMET la hizo y lo avisa: ese dinero salió dos veces y lo pierde KORUM, con el tipo de asiento de un pago a KORUM.
    expect(
      await notify(
        "REFUND",
        inFlight.order,
        inFlight.total,
        new Date(Date.now() + 60_000),
      ),
    ).toMatchObject({ status: 200, outcome: "PROCESSED" });
    const twice = await db.ledgerJournal.findUniqueOrThrow({
      where: {
        idempotencyKey: `debt-payment:refund-after-chargeback:${inFlight.order}`,
      },
      include: { entries: true },
    });
    expect(twice.kind).toBe("ENTITY_KORUM_PAYMENT_CHARGEBACK");
    expect(linesOf(twice.entries)).toEqual({
      "DEBIT:CHARGEBACK_LOSSES": inFlight.total,
      "CREDIT:PSP_CLEARING": inFlight.total,
    });
    expect(await chargebackAlert(inFlight.order)).toMatchObject({
      severity: "CRITICAL",
      detailJson: expect.objectContaining({
        refundInFlight: false,
        excessRefundedAfterChargebackCents: inFlight.total,
      }),
    });
    expect(
      await db.auditLog.count({
        where: {
          action: "korum_payment.excess_refunded_after_chargeback",
          targetId: String(reserved.id),
        },
      }),
    ).toBe(1);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});
