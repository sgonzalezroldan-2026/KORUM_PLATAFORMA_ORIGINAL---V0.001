import {
  amountsOfCharge,
  CHARGED_PARTIAL_REASONS,
  CHARGED_REFUND_CAUSES,
  entityChargeAmounts,
  entityChargeLines,
  fixedPartOf,
  NO_ENTITY_CHARGE,
  settleEntityCharge,
  type EntityChargeAmounts,
  type RefundForCharge
} from '@/core/finance/entity-refund-charge';
import { postJournal } from '@/core/finance/ledger.service';
import { NO_DEBT, payoutFigures, type DebtCollectionInput, type PayoutFigures, type PayoutFiguresInput } from '@/core/payouts/campaign-payout-rules';
import { refundFeeKey } from '@/core/finance/refund-costs';
import type { Db } from '@/lib/db';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { createEntityDebtInTx, debtInputFor } from '@/services/debts/entity-debts';
import { issueEntityChargeInvoiceInTx } from '@/services/invoicing/entity-charge-invoice';
import { loadRefundFee } from './refund-fee';

/**
 * El cargo a la entidad por las devoluciones que provocó en un evento o una venta de vales (Sprint 5.20b2; decisiones 63, 69, 70, 179, 180 y 184 a 186), leído
 * del libro mayor. Las cuentas, en `src/core/finance/entity-refund-charge.ts`; aquí, de dónde salen y cómo nace.
 *
 * - **De dónde salen:** cada devolución que paga la entidad (entera, por su motivo; o de lo no gastado de unos vales, por el suyo y sin que la provoque KORUM),
 *   aprobada o ya hecha (también si después llegó un contracargo de ese cobro: la devolución ya se hizo; nunca una anulada, una retenida en revisión o una que
 *   acabó en contracargo antes de hacerse). La gestión devuelta sale del asiento de la aprobación
 *   de esa devolución, tal como se devolvió; la pasarela, del asiento del coste de PAYCOMET de su cobro; el coste de devolver, del asiento de la devolución o,
 *   si aún no se ha confirmado, del motor de reglas de hoy (la diferencia, si cambia antes de confirmarse, la asume KORUM).
 * - **Uno por venta, una sola vez** (`EntityRefundCharge`, único por iniciativa): al aprobar su liquidación, al terminar de devolverse una venta que se queda sin
 *   dinero o al cerrarla la plataforma porque el cargo se lo lleva todo. Desde entonces se leen sus importes guardados: no se recalcula. Lo que la venta no
 *   cubre nace como deuda de la entidad (`EntityDebt`, Sprint 5.20c), con su aviso y su plazo.
 */

/**
 * Las devoluciones que paga la entidad, como filtro de la base: las enteras de una entrada o unos vales por su motivo, aprobadas o hechas (también la ya hecha
 * de un cobro que después recibió un contracargo, que se lleva su propio caso); y las de lo no gastado, por el suyo y sin que las provoque KORUM. Nunca una
 * anulada, una retenida en revisión ni una que acabó en contracargo antes de hacerse (sin `refundedAt`: el dinero no se llegó a devolver).
 */
export const CHARGED_REFUND_FILTER = {
  full: { type: 'TICKET' as const, refundCause: { in: [...CHARGED_REFUND_CAUSES] }, OR: [{ status: { in: ['REFUND_PENDING' as const, 'REFUNDED' as const] } }, { status: 'CHARGEBACK' as const, refundedAt: { not: null } }] },
  partial: { reason: { in: [...CHARGED_PARTIAL_REASONS] }, causedByKorum: false, status: { in: ['PENDING' as const, 'REFUNDED' as const] } }
};

/** Las devoluciones de una venta que paga la entidad, cada una con lo que dice el libro mayor de su cobro. */
export async function chargedRefundsOf(db: Db, initiative: { id: number; organizationId: string }): Promise<RefundForCharge[]> {
  // Una detrás de otra (N71, Sprint 5.20c3): `db` puede ser una transacción, que tiene una sola conexión.
  const full = await db.contribution.findMany({
    where: { initiativeId: initiative.id, ...CHARGED_REFUND_FILTER.full },
    orderBy: { id: 'asc' },
    select: { id: true, status: true, totalChargedCents: true, gatewayFixedCents: true }
  });
  const partial = await db.partialRefund.findMany({
    where: { initiativeId: initiative.id, ...CHARGED_REFUND_FILTER.partial },
    orderBy: { id: 'asc' },
    select: { contributionId: true, status: true, amountCents: true, contribution: { select: { totalChargedCents: true, gatewayFixedCents: true } } }
  });
  if (full.length === 0 && partial.length === 0) return [];

  const ids = [...new Set([...full.map((row) => row.id), ...partial.map((row) => row.contributionId)])];
  const approvalKeys = [...full.map((row) => `payment:refund-approval:${row.id}`), ...partial.map((row) => `payment:partial-refund-approval:${row.contributionId}`)];
  const feeKeys = [...full.map((row) => refundFeeKey(row.id, false)), ...partial.map((row) => refundFeeKey(row.contributionId, true))];
  const approvals = await db.ledgerJournal.findMany({ where: { idempotencyKey: { in: approvalKeys } }, select: { idempotencyKey: true, entries: { select: { account: true, direction: true, amountCents: true } } } });
  const gateways = await db.ledgerJournal.findMany({ where: { contributionId: { in: ids }, kind: 'GATEWAY_FEE' }, select: { contributionId: true, entries: { select: { account: true, direction: true, amountCents: true } } } });
  const fees = await db.ledgerJournal.findMany({ where: { idempotencyKey: { in: feeKeys } }, select: { idempotencyKey: true, entries: { select: { account: true, direction: true, amountCents: true } } } });
  const refundFeeNow = await loadRefundFee(db, initiative.organizationId);
  const rates = await loadGatewayRates(db, initiative.organizationId);
  type Entry = { account: string; direction: string; amountCents: number };
  const debited = (entries: readonly Entry[], accounts: readonly string[]) => entries.filter((entry) => entry.direction === 'DEBIT' && accounts.includes(entry.account)).reduce((sum, entry) => sum + entry.amountCents, 0);
  const feeReturned = new Map(approvals.map((journal) => [journal.idempotencyKey, debited(journal.entries, ['KORUM_REVENUE_TICKET_FEE', 'TAX_PAYABLE_VAT'])]));
  const gatewayOf = new Map<number, number>();
  for (const journal of gateways) if (journal.contributionId !== null) gatewayOf.set(journal.contributionId, (gatewayOf.get(journal.contributionId) ?? 0) + debited(journal.entries, ['GATEWAY_FEES_EXPENSE']));
  const feePosted = new Map(fees.map((journal) => [journal.idempotencyKey, debited(journal.entries, ['REFUND_FEES_EXPENSE'])]));

  // Coste de devolver: el asentado al confirmarse; si aún no se ha confirmado, el de hoy; una ya hecha sin asiento es que costó 0.
  const refundFee = (key: string, done: boolean) => feePosted.get(key) ?? (done ? 0 : refundFeeNow);
  const refunds: RefundForCharge[] = [];
  for (const row of full) {
    const gatewayCents = gatewayOf.get(row.id) ?? 0;
    refunds.push({
      feeGrossCents: feeReturned.get(`payment:refund-approval:${row.id}`) ?? 0,
      gatewayCents,
      gatewayFixedCents: fixedPartOf(row.gatewayFixedCents, rates.fixedCents, gatewayCents),
      chargedCents: row.totalChargedCents,
      refundedCents: row.totalChargedCents,
      refundFeeCents: refundFee(refundFeeKey(row.id, false), row.status !== 'REFUND_PENDING')
    });
  }
  for (const row of partial) {
    const gatewayCents = gatewayOf.get(row.contributionId) ?? 0;
    refunds.push({
      feeGrossCents: feeReturned.get(`payment:partial-refund-approval:${row.contributionId}`) ?? 0,
      gatewayCents,
      gatewayFixedCents: fixedPartOf(row.contribution.gatewayFixedCents, rates.fixedCents, gatewayCents),
      chargedCents: row.contribution.totalChargedCents,
      refundedCents: row.amountCents,
      refundFeeCents: refundFee(refundFeeKey(row.contributionId, true), row.status === 'REFUNDED')
    });
  }
  return refunds;
}

/** El cargo de una venta: el ya nacido, con sus importes guardados, o el que nacería hoy. Nada en lo que no es un evento ni una venta de vales. */
export async function entityChargeFor(db: Db, initiative: { id: number; organizationId: string; format: string }): Promise<EntityChargeAmounts> {
  if (initiative.format !== 'TICKETING') return NO_ENTITY_CHARGE;
  const born = await db.entityRefundCharge.findUnique({ where: { initiativeId: initiative.id } });
  if (born) return amountsOfCharge(born);
  return entityChargeAmounts(await chargedRefundsOf(db, initiative));
}

/**
 * Lo que necesita una iniciativa para calcular su liquidación con el cargo: sus cifras, de qué entidad y de qué tipo es y si es una campaña al 0 % con su destino
 * declarado (`exemptPurposeType`, obligatorio para que ningún llamador lo olvide).
 */
export type ChargeableInitiative = Omit<PayoutFiguresInput, 'entityChargeCents' | 'debt'> & { id: number; organizationId: string; format: string; exemptPurposeType: string | null };

/** Una campaña al 0 % (la que declaró su destino) nunca paga deudas de la entidad (decisión 211): ni por etapas, ni con «Descontad toda la deuda», ni sola. */
export const exemptFromDebts = (initiative: { exemptPurposeType: string | null }): boolean => initiative.exemptPurposeType !== null;

/**
 * Las cifras de la liquidación de una venta con el cargo que hoy le toca (Sprint 5.20b2) y lo que se descuenta hoy de las deudas de la entidad (Sprint 5.20c):
 * las usan la petición, el panel, la aprobación y la entrega automática, para que ninguna se olvide de descontarlos. Quien aprueba bloquea antes las deudas.
 * La de una campaña al 0 % no descuenta nada (decisión 211).
 */
export async function payoutFiguresWithCharge(
  db: Db,
  initiative: ChargeableInitiative,
  now: Date
): Promise<{ charge: EntityChargeAmounts; debt: DebtCollectionInput; figures: PayoutFigures }> {
  // Una detrás de otra (N71): `db` puede ser una transacción.
  const charge = await entityChargeFor(db, initiative);
  const debt = exemptFromDebts(initiative) ? { ...NO_DEBT, now } : await debtInputFor(db, initiative.organizationId, now);
  return { charge, debt, figures: payoutFigures({ ...initiative, entityChargeCents: charge.totalCents, debt }) };
}

export interface ChargeBirth {
  initiative: { id: number; organizationId: string; title: string };
  amounts: EntityChargeAmounts;
  /** Lo que queda de la venta para cobrarlo: lo que se descuenta de su liquidación (0 si no hay ninguna). */
  availableCents: number;
  payoutId: number | null;
}

/**
 * El cargo nace (decisión 179): su fila con lo descontado y la deuda, su asiento y su factura completa a la entidad, en la transacción de quien llama (la
 * aprobación de la liquidación, el cierre por el cargo o el final de las devoluciones de una venta sin dinero). Lo descontado se cobra en el asiento de la
 * liquidación (`payoutApprovalLines`). Sin importe, solo queda la fila: así no se vuelve a calcular.
 */
export async function createEntityChargeInTx(tx: Db, birth: ChargeBirth, now: Date) {
  const { deductedCents, debtCents } = settleEntityCharge(birth.amounts.totalCents, birth.payoutId === null ? 0 : birth.availableCents);
  const charge = await tx.entityRefundCharge.create({
    data: {
      organizationId: birth.initiative.organizationId,
      initiativeId: birth.initiative.id,
      payoutId: birth.payoutId,
      refunds: birth.amounts.refunds,
      digitalFeeCents: birth.amounts.digitalFeeCents,
      digitalFeeVatCents: birth.amounts.digitalFeeVatCents,
      gatewayCents: birth.amounts.gatewayCents,
      gatewayVatCents: birth.amounts.gatewayVatCents,
      refundCostCents: birth.amounts.refundCostCents,
      refundCostVatCents: birth.amounts.refundCostVatCents,
      totalCents: birth.amounts.totalCents,
      deductedCents,
      debtCents,
      createdAt: now
    }
  });
  if (birth.amounts.totalCents <= 0) return charge;
  await postJournal(tx, {
    idempotencyKey: `entity-charge:${birth.initiative.id}`,
    kind: 'ENTITY_REFUND_CHARGE',
    description: `Cargo a la entidad por las devoluciones que provocó: ${birth.initiative.title}`,
    organizationId: birth.initiative.organizationId,
    initiativeId: birth.initiative.id,
    payoutId: birth.payoutId,
    occurredAt: now,
    createdById: 'system',
    lines: entityChargeLines(birth.initiative.organizationId, birth.amounts)
  });
  await tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      organizationId: birth.initiative.organizationId,
      action: 'entity_charge.created',
      targetType: 'Initiative',
      targetId: String(birth.initiative.id),
      metadataJson: { chargeId: charge.id, payoutId: birth.payoutId, refunds: birth.amounts.refunds, totalCents: birth.amounts.totalCents, deductedCents, debtCents }
    }
  });
  await issueEntityChargeInvoiceInTx(tx, { chargeId: charge.id, organizationId: birth.initiative.organizationId, initiativeTitle: birth.initiative.title, amounts: birth.amounts }, now);
  // Lo que la venta no cubrió es deuda de la entidad (Sprint 5.20c, decisión 190): nace con su aviso y su plazo.
  await createEntityDebtInTx(tx, { organizationId: birth.initiative.organizationId, initiativeId: birth.initiative.id, origin: 'REFUND_CHARGE', sourceId: charge.id, amountCents: debtCents }, now);
  return charge;
}
