import { invalidRuleFields } from "@/core/admin/global-rules";
import {
  serviceAmounts,
  serviceReference,
  serviceRequestSchema,
  serviceWithdrawSchema,
} from "@/core/finance/korum-payment-rules";
import {
  assertVerifiedSuperadmin,
  revalidateActor,
  type VerifiedSuperadminActor,
} from "@/core/security/verified-actor";
import { DEBT_PAYMENT_PENDING_MINUTES } from "@/core/finance/entity-debt-payment-rules";
import type { KorumServiceRequestStatus } from "@/generated/prisma/enums";
import { inTransaction, type Db } from "@/lib/db";
import type { RequestMeta } from "@/repositories/tenant-guard";
import { writeAudit } from "@/services/audit/audit.service";
import {
  queueServiceRequestedNotice,
  queueServiceWithdrawnNotice,
} from "@/services/korum-payments/korum-payment-notices";
import { auditWho } from "./global-rules.service";

/**
 * Servicios que KORUM pide a una entidad (Sprint 5.20c4, decisiones 198, 233 y 234): desde la ficha 360º, el Super-Admin con su segundo factor reciente escribe el
 * concepto y la base sin IVA; el 21 % va encima y la entidad lo paga entero desde Liquidaciones, con su factura completa. **No es una deuda:** no se descuenta de
 * las liquidaciones, no bloquea publicar ni tiene plazo; queda pendiente hasta que se paga o el Super-Admin lo retira con una explicación que recibe la entidad.
 * Una entidad cerrada no recibe servicios y, al cerrarse, los que tenía pendientes se retiran solos (`withdrawOpenServicesOnCloseInTx`).
 */

export type ServiceRequestRejection =
  "INVALID" | "NOT_FOUND" | "ARCHIVED" | "NOT_OPEN";

export class ServiceRequestError extends Error {
  constructor(
    readonly reason: ServiceRequestRejection,
    readonly fields: string[] = [],
  ) {
    super(`No se puede tramitar el servicio: ${reason}.`);
    this.name = "ServiceRequestError";
  }
}

export interface ServiceRequestRow {
  id: number;
  reference: string;
  concept: string;
  baseCents: number;
  vatCents: number;
  totalCents: number;
  status: KorumServiceRequestStatus;
  createdAt: Date;
  paidAt: Date | null;
  withdrawnAt: Date | null;
  /** La explicación del Super-Admin; vacía en un servicio que se retiró solo al cerrarse la entidad (`withdrawnOnClose`, que la pantalla dice con su texto). */
  withdrawExplanation: string | null;
  withdrawnOnClose: boolean;
  /** Pagado, pero su cobro se devolvió por un contracargo con la entidad ya cerrada: el servicio no vuelve a quedar pendiente (decisión 233). */
  chargedBackOnClose: boolean;
  /** Un pago empezado hace menos de `DEBT_PAYMENT_PENDING_MINUTES` y sin respuesta de PAYCOMET (la misma ventana que el panel): si se retira ahora y se cobra, se devuelve entero. */
  paymentPending: boolean;
}

/** Los servicios de una entidad, del más reciente al más antiguo (la ficha 360º y el panel enseñan los mismos). */
export async function loadServiceRequests(
  db: Db,
  organizationId: string,
  take = 50,
  now: Date = new Date(),
): Promise<ServiceRequestRow[]> {
  const inProgressSince = new Date(
    now.getTime() - DEBT_PAYMENT_PENDING_MINUTES * 60_000,
  );
  const rows = await db.korumServiceRequest.findMany({
    where: { organizationId },
    orderBy: { id: "desc" },
    take,
    select: {
      id: true,
      concept: true,
      baseCents: true,
      vatCents: true,
      totalCents: true,
      status: true,
      createdAt: true,
      paidAt: true,
      withdrawnAt: true,
      withdrawExplanation: true,
      withdrawnById: true,
      payments: {
        where: { status: "PENDING", createdAt: { gt: inProgressSince } },
        select: { id: true },
        take: 1,
      },
    },
  });
  const paid = rows.filter((row) => row.status === "PAID").map((row) => row.id);
  const stillPaid = new Set(
    paid.length === 0
      ? []
      : (
          await db.entityDebtPayment.findMany({
            where: {
              organizationId,
              purpose: "SERVICE",
              serviceRequestId: { in: paid },
              status: "COMPLETED",
              appliedCents: { gt: 0 },
            },
            select: { serviceRequestId: true },
          })
        ).map((payment) => payment.serviceRequestId),
  );
  return rows.map(({ payments, withdrawnById, ...row }) => {
    // Retirado por el cierre de la entidad: sin quien lo retiró y con la explicación interna del cierre (el usuario de una retirada del Super-Admin
    // podría borrarse algún día y dejar withdrawnById a nulo).
    const withdrawnOnClose =
      row.withdrawnAt !== null &&
      withdrawnById === null &&
      row.withdrawExplanation === CLOSED_ENTITY_WITHDRAW_EXPLANATION;
    return {
      ...row,
      withdrawExplanation: withdrawnOnClose ? null : row.withdrawExplanation,
      withdrawnOnClose,
      chargedBackOnClose: row.status === "PAID" && !stillPaid.has(row.id),
      reference: serviceReference(row.id),
      paymentPending: payments.length > 0,
    };
  });
}

export async function requestKorumService(
  db: Db,
  actor: VerifiedSuperadminActor,
  organizationId: string,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
): Promise<{ id: number; reference: string; totalCents: number }> {
  assertVerifiedSuperadmin(actor, "korum_service.request", now);
  const parsed = serviceRequestSchema.safeParse(raw);
  if (!parsed.success)
    throw new ServiceRequestError("INVALID", invalidRuleFields(parsed.error));
  const amounts = serviceAmounts(parsed.data.baseCents);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, "korum_service.request", now);
    // La fila de la entidad bloqueada, como el cierre de la tarea diaria: o el cierre ve este servicio y lo retira, o este ve la entidad ya cerrada.
    const { count } = await tx.organization.updateMany({
      where: { id: organizationId },
      data: { updatedAt: now },
    });
    if (count === 0) throw new ServiceRequestError("NOT_FOUND");
    const organization = await tx.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { archivedAt: true },
    });
    if (organization.archivedAt !== null)
      throw new ServiceRequestError("ARCHIVED");
    const created = await tx.korumServiceRequest.create({
      data: {
        organizationId,
        concept: parsed.data.concept,
        ...amounts,
        createdById: actor.userId,
        createdAt: now,
      },
      select: { id: true },
    });
    await queueServiceRequestedNotice(tx, {
      id: created.id,
      organizationId,
      concept: parsed.data.concept,
      ...amounts,
    });
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: "korum_service.requested",
      targetType: "KorumServiceRequest",
      targetId: String(created.id),
      metadata: { concept: parsed.data.concept, ...amounts },
    });
    return {
      id: created.id,
      reference: serviceReference(created.id),
      totalCents: amounts.totalCents,
    };
  });
}

export async function withdrawKorumService(
  db: Db,
  actor: VerifiedSuperadminActor,
  organizationId: string,
  serviceId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
): Promise<void> {
  assertVerifiedSuperadmin(actor, "korum_service.withdraw", now);
  const parsed = serviceWithdrawSchema.safeParse(raw);
  if (!parsed.success)
    throw new ServiceRequestError("INVALID", ["explanation"]);
  const { explanation } = parsed.data;
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, "korum_service.withdraw", now);
    // El servicio bloqueado (sin bloquear la entidad, así que no choca con el cobro ni con el cierre, que la bloquean antes): un pago que se confirma a la vez
    // lo ve retirado y se devuelve entero, o lo encuentra pagado.
    const { count } = await tx.korumServiceRequest.updateMany({
      where: { id: serviceId, organizationId },
      data: { updatedAt: now },
    });
    if (count === 0) throw new ServiceRequestError("NOT_FOUND");
    const request = await tx.korumServiceRequest.findUniqueOrThrow({
      where: { id: serviceId },
      select: { id: true, concept: true, totalCents: true, status: true },
    });
    if (request.status !== "OPEN") throw new ServiceRequestError("NOT_OPEN");
    await tx.korumServiceRequest.update({
      where: { id: serviceId },
      data: {
        status: "WITHDRAWN",
        withdrawnAt: now,
        withdrawnById: actor.userId,
        withdrawExplanation: explanation,
      },
    });
    const archived =
      (
        await tx.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: { archivedAt: true },
        })
      ).archivedAt !== null;
    if (!archived)
      await queueServiceWithdrawnNotice(
        tx,
        {
          id: request.id,
          organizationId,
          concept: request.concept,
          totalCents: request.totalCents,
        },
        explanation,
      );
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: "korum_service.withdrawn",
      targetType: "KorumServiceRequest",
      targetId: String(serviceId),
      metadata: { explanation, totalCents: request.totalCents },
    });
  });
}

/**
 * Lo que queda guardado como explicación de los servicios pendientes que se retiran solos al cerrarse una entidad (sin persona: la base lo admite sin
 * `withdrawnById`). Es un dato interno: la consola no lo enseña, sino su texto del catálogo en cada idioma (`withdrawnOnClose`).
 */
export const CLOSED_ENTITY_WITHDRAW_EXPLANATION =
  "Retirado al cerrarse la entidad.";

/**
 * Al cerrarse la entidad, los servicios que tenía pendientes se retiran solos, en la transacción del cierre: ya no tiene panel para pagarlos. Sin aviso (la
 * entidad ya no tiene acceso) y con su auditoría. Un servicio que se estaba pagando y se cobra después se devuelve entero.
 */
export async function withdrawOpenServicesOnCloseInTx(
  tx: Db,
  organizationId: string,
  now: Date,
): Promise<number> {
  // Lee y retira en una sola sentencia: la auditoría lleva solo los que retiró este cierre, nunca uno que el Super-Admin retiraba a la vez (N110).
  const open = await tx.korumServiceRequest.updateManyAndReturn({
    where: { organizationId, status: "OPEN" },
    data: {
      status: "WITHDRAWN",
      withdrawnAt: now,
      withdrawExplanation: CLOSED_ENTITY_WITHDRAW_EXPLANATION,
    },
    select: { id: true, totalCents: true },
  });
  if (open.length === 0) return 0;
  await tx.auditLog.createMany({
    data: open.map((row) => ({
      actorType: "SYSTEM" as const,
      organizationId,
      action: "korum_service.withdrawn",
      targetType: "KorumServiceRequest",
      targetId: String(row.id),
      metadataJson: { totalCents: row.totalCents, entityClosed: true },
    })),
  });
  return open.length;
}

export interface AdminKorumPaymentRow {
  id: number;
  order: string;
  purpose: "VOLUNTARY" | "SERVICE";
  status: "COMPLETED" | "CHARGEBACK";
  amountCents: number;
  appliedCents: number;
  /** Lo que se cobró y no se aplicó (un servicio ya retirado, la entidad ya cerrada): se devuelve entero. */
  excessCents: number;
  excessRefunded: boolean;
  excessCancelled: boolean;
  serviceReference: string | null;
  invoiceNumber: string | null;
  at: Date;
}

/** Los pagos a KORUM cobrados (o devueltos por el banco) de una entidad, del más reciente al más antiguo, para la ficha 360º: aportaciones y servicios. */
export async function loadKorumPaymentsForAdmin(
  db: Db,
  organizationId: string,
  take = 20,
): Promise<AdminKorumPaymentRow[]> {
  const rows = await db.entityDebtPayment.findMany({
    where: {
      organizationId,
      purpose: { in: ["VOLUNTARY", "SERVICE"] },
      status: { in: ["COMPLETED", "CHARGEBACK"] },
    },
    orderBy: { id: "desc" },
    take,
    select: {
      id: true,
      paycometOrder: true,
      purpose: true,
      status: true,
      amountCents: true,
      appliedCents: true,
      excessCents: true,
      excessRefundedAt: true,
      excessCancelledAt: true,
      serviceRequestId: true,
      completedAt: true,
      chargebackAt: true,
      createdAt: true,
      invoices: {
        where: { invoiceType: "F1" },
        select: { invoiceNumber: true },
        take: 1,
      },
    },
  });
  return rows.flatMap((row): AdminKorumPaymentRow[] =>
    row.purpose === "DEBT" ||
    (row.status !== "COMPLETED" && row.status !== "CHARGEBACK")
      ? []
      : [
          {
            id: row.id,
            order: row.paycometOrder,
            purpose: row.purpose,
            status: row.status,
            amountCents: row.amountCents,
            appliedCents: row.appliedCents,
            excessCents: row.excessCents,
            excessRefunded: row.excessRefundedAt !== null,
            // Lo que sobraba y un contracargo dejó sin devolver: ya no se devuelve.
            excessCancelled: row.excessCancelledAt !== null,
            serviceReference:
              row.serviceRequestId === null
                ? null
                : serviceReference(row.serviceRequestId),
            invoiceNumber: row.invoices[0]?.invoiceNumber ?? null,
            at: row.chargebackAt ?? row.completedAt ?? row.createdAt,
          },
        ],
  );
}
