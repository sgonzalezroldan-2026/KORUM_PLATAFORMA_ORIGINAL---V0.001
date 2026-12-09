import { z } from 'zod';
import { explanationSchema } from '@/core/finance/chargeback-review-rules';
import { breachHasInvoice } from '@/core/finance/entity-breach-debt-rules';
import {
  DEBT_ADJUST_REASONS,
  debtAdjustmentLines,
  debtBlocksPublishing,
  debtReference,
  extendedDueAt,
  forgivenInvoiceLines,
  claimFeeShareOf,
  forgivenLines,
  remainingInvoiceLines,
  type DebtAdjustReason,
  type RectifiableLine
} from '@/core/finance/entity-debt-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { queueDebtAdjustedNotice } from '@/services/debts/debt-notices';
import { clearFullDeductionIfSettledInTx } from '@/services/debts/debt-standing';
import { unissuedChargebackFeeRemaining } from '@/services/invoicing/chargeback-fee-invoice';
import { entityBreachPendingKey } from '@/services/invoicing/entity-breach-invoice';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { RectificationNotAllowedError, rectifyByDifference } from '@/services/invoicing/invoice.service';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { auditWho } from './global-rules.service';

/**
 * Lo que el Super-Admin puede hacer con una deuda de una entidad desde la consola (Sprint 5.20c, decisiones 193 y 194). Todo con el segundo factor reciente, una
 * explicación (sin datos personales: la recibe la entidad), auditoría y aviso a quienes firman y al email general de la entidad. **Nunca se edita la deuda:**
 *
 * - **Rebajarla** (de acuerdo con la entidad, por un error de cálculo, tras revisar el caso u otro motivo): un movimiento con su asiento que deja de contar ese
 *   importe como ingreso de KORUM, con su cuota; si la deuda llevaba factura (el cargo por las devoluciones), su rectificativa por lo rebajado. Se decide sobre lo
 *   que quedaba al abrir la consola (`expectedOutstandingCents`): si una liquidación la ha bajado mientras tanto, no se rebaja y se pide volver a mirarla.
 * - **Dejar de reclamarla porque no se paga:** el movimiento y su asiento como pérdida de KORUM; el ingreso y la factura no se tocan.
 * - **Ampliar el plazo**, a un día posterior (y nunca anterior a hoy): mientras esté en plazo no impide publicar, y el día del cobro entero se mueve con él. Si
 *   tenía el bloqueo levantado, el plazo nuevo lo vuelve a armar: si vuelve a vencer, vuelve a bloquear.
 * - **Levantar el bloqueo** de una deuda vencida: la entidad vuelve a publicar aunque la siga debiendo, y se sigue descontando de sus liquidaciones.
 *
 * Suspender a la entidad por una deuda se hace con el procedimiento de siempre de la ficha 360º.
 */

export type DebtAdjustRejection = 'INVALID' | 'NOT_FOUND' | 'SETTLED' | 'STALE' | 'AMOUNT_TOO_HIGH' | 'INVOICE_UNAVAILABLE' | 'DATE_NOT_LATER' | 'NOT_BLOCKING';

export class DebtAdjustError extends Error {
  constructor(
    readonly reason: DebtAdjustRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede cambiar la deuda: ${reason}.`);
    this.name = 'DebtAdjustError';
  }
}

/** El plazo nuevo no pasa de un año desde hoy: más es otra conversación con la entidad. */
export const DEBT_EXTENSION_MAX_DAYS = 365;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const amountCents = z.number().int().positive().max(2_147_483_647);

export const debtAdjustSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('REDUCE'),
      reason: z.enum(DEBT_ADJUST_REASONS as [DebtAdjustReason, ...DebtAdjustReason[]]),
      amountCents,
      /** Lo que quedaba por pagar cuando el Super-Admin lo decidió: si ha cambiado, no se rebaja (`STALE`). */
      expectedOutstandingCents: amountCents,
      explanation: explanationSchema
    })
    .strict(),
  z.object({ action: z.literal('EXTEND'), dueOn: isoDay, explanation: explanationSchema }).strict(),
  z.object({ action: z.literal('LIFT_BLOCK'), explanation: explanationSchema }).strict()
]);
export type DebtAdjustment = z.infer<typeof debtAdjustSchema>;

export type DebtAdjustOutcome = { action: DebtAdjustment['action']; outstandingCents: number; rectificationNumber: string | null };

// Las líneas del cargo por las devoluciones, desde el Sprint 5.20c3 la de la comisión que correspondía de una deuda por incumplimiento y desde el 5.20c3d la de la
// tasa de PAYCOMET de un contracargo reclamado.
const RECTIFIABLE: ReadonlySet<string> = new Set(['REFUNDED_DIGITAL_FEE', 'REFUNDED_GATEWAY_FEE', 'REFUND_COST', 'BRACKET_FEE', 'CHARGEBACK_FEE']);
const asRectifiable = (lines: readonly { kind: string; baseAmountCents: number; taxAmountCents: number; totalAmountCents: number }[]): RectifiableLine[] =>
  lines.filter((line) => RECTIFIABLE.has(line.kind)).map((line) => ({ kind: line.kind as RectifiableLine['kind'], baseAmountCents: line.baseAmountCents, taxAmountCents: line.taxAmountCents, totalAmountCents: line.totalAmountCents }));

/**
 * La factura de la deuda con lo que le queda sin rectificar, o `null` si no se puede rectificar ahora (sin emitir, sin datos del emisor o ya vaciada): la del cargo
 * por las devoluciones, desde el Sprint 5.20c3 la de la comisión que correspondía de una deuda por incumplimiento y desde el 5.20c3d la de la tasa de PAYCOMET
 * de un contracargo reclamado (también la usa la revisión de un caso).
 */
export async function debtInvoiceOf(tx: Db, source: { entityRefundChargeId: number } | { entityDebtId: number }) {
  const invoice = await tx.invoice.findFirst({
    where: { ...source, invoiceType: 'F1' },
    // En el orden de la factura (gestión, pasarela, coste de devolver): lo perdonado se reparte de la última línea a la primera.
    select: { id: true, invoiceNumber: true, purgedAt: true, lines: { orderBy: { position: 'asc' }, select: { kind: true, baseAmountCents: true, taxAmountCents: true, totalAmountCents: true } }, rectifications: { select: { lines: { select: { kind: true, baseAmountCents: true, taxAmountCents: true, totalAmountCents: true } } } } }
  });
  if (!invoice || invoice.purgedAt) return null;
  return { id: invoice.id, invoiceNumber: invoice.invoiceNumber, remaining: remainingInvoiceLines(asRectifiable(invoice.lines), asRectifiable(invoice.rectifications.flatMap((rectification) => rectification.lines))) };
}

/**
 * Aplica un cambio a una deuda. `invoicing`: el emisor de las facturas, leído antes de abrir la transacción (necesita otra conexión); sin él, una deuda con factura
 * no se puede rebajar (sí dejar de reclamarla).
 */
export async function adjustEntityDebt(
  db: Db,
  actor: VerifiedSuperadminActor,
  debtId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
  options: { invoicing?: InvoicingContext | undefined } = {}
): Promise<DebtAdjustOutcome> {
  assertVerifiedSuperadmin(actor, 'debt.adjust', now);
  const parsed = debtAdjustSchema.safeParse(raw);
  if (!parsed.success) throw new DebtAdjustError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'form')))]);
  const adjustment = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'debt.adjust', now);
    // La deuda bloqueada antes de leerla: una liquidación que la descuenta, el repaso diario u otro Super-Admin esperan su turno.
    const { count } = await tx.entityDebt.updateMany({ where: { id: debtId }, data: { updatedAt: now } });
    if (count === 0) throw new DebtAdjustError('NOT_FOUND');
    const debt = await tx.entityDebt.findUniqueOrThrow({
      where: { id: debtId },
      select: {
        id: true,
        organizationId: true,
        initiativeId: true,
        origin: true,
        breachKind: true,
        entityRefundChargeId: true,
        chargebackCaseId: true,
        chargebackCase: { select: { claimFeeCents: true } },
        originalCents: true,
        outstandingCents: true,
        dueAt: true,
        settledAt: true,
        publishBlockLiftedAt: true,
        initiative: { select: { title: true } }
      }
    });
    if (debt.settledAt !== null) throw new DebtAdjustError('SETTLED');
    const reference = debtReference(debt.id);
    const who = auditWho(actor, meta);

    if (adjustment.action === 'EXTEND') {
      const dueAt = extendedDueAt(adjustment.dueOn);
      const latest = Date.parse(`${madridIsoDate(now)}T00:00:00Z`) + DEBT_EXTENSION_MAX_DAYS * 86_400_000;
      if (!dueAt || dueAt.getTime() <= debt.dueAt.getTime() || dueAt.getTime() <= now.getTime() || Date.parse(`${adjustment.dueOn}T00:00:00Z`) > latest) throw new DebtAdjustError('DATE_NOT_LATER', ['dueOn']);
      // El plazo nuevo vuelve a armar el bloqueo: si vuelve a vencer sin pagarse, la entidad deja de publicar otra vez (el aviso del plazo nuevo lo dice).
      await tx.entityDebt.update({ where: { id: debt.id }, data: { dueAt, publishBlockLiftedAt: null } });
      await writeAudit(tx, {
        ...who,
        organizationId: debt.organizationId,
        action: 'entity_debt.extended',
        targetType: 'EntityDebt',
        targetId: String(debt.id),
        metadata: { initiativeId: debt.initiativeId, from: debt.dueAt.toISOString(), to: dueAt.toISOString(), blockRearmed: debt.publishBlockLiftedAt !== null, explanation: adjustment.explanation }
      });
      await queueDebtAdjustedNotice(tx, debt, { kind: 'EXTENDED', dueAt }, adjustment.explanation, now);
      return { action: 'EXTEND', outstandingCents: debt.outstandingCents, rectificationNumber: null };
    }

    if (adjustment.action === 'LIFT_BLOCK') {
      if (!debtBlocksPublishing(debt, now)) throw new DebtAdjustError('NOT_BLOCKING');
      await tx.entityDebt.update({ where: { id: debt.id }, data: { publishBlockLiftedAt: now } });
      await writeAudit(tx, { ...who, organizationId: debt.organizationId, action: 'entity_debt.block_lifted', targetType: 'EntityDebt', targetId: String(debt.id), metadata: { initiativeId: debt.initiativeId, dueAt: debt.dueAt.toISOString(), explanation: adjustment.explanation } });
      await queueDebtAdjustedNotice(tx, debt, { kind: 'BLOCK_LIFTED' }, adjustment.explanation, now);
      return { action: 'LIFT_BLOCK', outstandingCents: debt.outstandingCents, rectificationNumber: null };
    }

    // Rebajar o dejar de reclamar: sobre lo que el Super-Admin vio (una liquidación puede haberla bajado mientras tanto) y nunca más de lo que queda.
    if (adjustment.expectedOutstandingCents !== debt.outstandingCents) throw new DebtAdjustError('STALE');
    if (adjustment.amountCents > debt.outstandingCents) throw new DebtAdjustError('AMOUNT_TOO_HIGH', ['amountCents']);
    const writtenOff = adjustment.reason === 'UNPAID_WRITE_OFF';
    let forgiven: RectifiableLine[] = [];
    let rectification: { id: number; invoiceNumber: string } | null = null;
    // Rebajar el cargo por las devoluciones (o la comisión que correspondía de una deuda por incumplimiento, Sprint 5.20c3) lleva su rectificativa (decisión 193):
    // sin una factura que rectificar (aún sin emitir, sin datos del emisor o ya vaciada a los 6 años) no se rebaja; se puede dejar de reclamar, que no la toca.
    // Una penalización no lleva IVA ni factura: se rebaja sin rectificativa.
    // Lo reclamado tras un contracargo con la tasa de PAYCOMET (Sprint 5.20c3d, decisión 225): la rebaja perdona primero lo que quede de la tasa, con su
    // rectificativa; si no queda nada de ella, el resto no lleva factura. Si la factura de la tasa aún no se ha emitido, el libro la deshace igual (la factura
    // nunca frena el dinero) y el reintento factura solo lo que quede.
    const claimFee = debt.origin === 'CHARGEBACK_CLAIM' && (debt.chargebackCase?.claimFeeCents ?? 0) > 0;
    const invoiced = debt.origin === 'REFUND_CHARGE' || (debt.origin === 'BREACH' && breachHasInvoice(debt.breachKind)) || claimFee;
    if (invoiced && !writtenOff) {
      const source = debt.origin === 'REFUND_CHARGE' ? (debt.entityRefundChargeId === null ? null : { entityRefundChargeId: debt.entityRefundChargeId }) : { entityDebtId: debt.id };
      const feeUnissued = claimFee && (await tx.invoice.count({ where: { entityDebtId: debt.id, invoiceType: 'F1' } })) === 0;
      const invoice = source === null || feeUnissued ? null : await debtInvoiceOf(tx, source);
      // Lo que queda de la tasa según el libro (un libro con más tasa deshecha que reclamada no se rebaja: se rechaza, no rompe).
      const feeLedgerRemaining = async () => {
        try {
          return await unissuedChargebackFeeRemaining(tx, debt.id, debt.chargebackCase?.claimFeeCents ?? 0);
        } catch (error) {
          if (error instanceof RangeError) throw new DebtAdjustError('INVOICE_UNAVAILABLE');
          throw error;
        }
      };
      if (!feeUnissued && (!invoice || !options.invoicing)) {
        // Lo reclamado tras un contracargo con la tasa ya rectificada entera no necesita factura: no queda nada de ella que rectificar (como antes del 5.20c3d).
        const feeLeft = claimFee ? (await feeLedgerRemaining()).reduce((sum, line) => sum + line.totalAmountCents, 0) : null;
        if (feeLeft !== 0) throw new DebtAdjustError('INVOICE_UNAVAILABLE');
      }
      const remaining = invoice && options.invoicing ? invoice.remaining : feeUnissued ? await feeLedgerRemaining() : [];
      const feeRemaining = remaining.reduce((sum, line) => sum + line.totalAmountCents, 0);
      const rectifiedCents = claimFee ? claimFeeShareOf(adjustment.amountCents, feeRemaining) : adjustment.amountCents;
      try {
        forgiven = rectifiedCents > 0 ? forgivenLines(remaining, rectifiedCents) : [];
      } catch (error) {
        if (error instanceof RangeError) throw new DebtAdjustError('INVOICE_UNAVAILABLE');
        throw error;
      }
      // Con la factura aún sin emitir y toda la tasa rebajada, ya no hay nada que facturar: su alerta se cierra (el reintento lo haría al día siguiente).
      if (feeUnissued && rectifiedCents >= feeRemaining) await resolveAlert(tx, entityBreachPendingKey(debt.id), now);
      if (invoice && options.invoicing && forgiven.length > 0) {
        try {
          const issued = await rectifyByDifference(
            tx,
            {
              invoiceId: invoice.id,
              issuerTaxId: options.invoicing.issuerTaxId,
              issuerName: options.invoicing.issuerName,
              keyring: options.invoicing.keyring,
              concept: `Rebaja de la deuda ${reference} · «${debt.initiative.title}»`,
              idempotencyKey: `invoice:debt-forgiven:${debt.id}:${now.getTime()}`,
              lines: forgivenInvoiceLines(forgiven)
            },
            now
          );
          rectification = { id: issued.id, invoiceNumber: issued.invoiceNumber };
        } catch (error) {
          if (error instanceof RectificationNotAllowedError) throw new DebtAdjustError('INVOICE_UNAVAILABLE');
          throw error;
        }
      }
    }
    const { journal, created } = await postJournal(tx, {
      idempotencyKey: `entity-debt:adjust:${debt.id}:${now.getTime()}`,
      kind: 'ENTITY_DEBT_ADJUSTMENT',
      description: `${writtenOff ? 'Deuda que KORUM deja de reclamar' : 'Rebaja de la deuda'} ${reference}`,
      organizationId: debt.organizationId,
      initiativeId: debt.initiativeId,
      occurredAt: now,
      createdById: actor.userId,
      lines: debtAdjustmentLines({ origin: debt.origin, breachKind: debt.breachKind, writtenOff, organizationId: debt.organizationId, amountCents: adjustment.amountCents, forgiven })
    });
    // Dos cambios de la misma deuda en el mismo milisegundo compartirían la clave: el segundo no reutiliza el asiento del primero.
    if (!created) throw new DebtAdjustError('STALE');
    await tx.entityDebtMovement.create({
      data: {
        debtId: debt.id,
        organizationId: debt.organizationId,
        kind: writtenOff ? 'WRITTEN_OFF' : 'FORGIVEN',
        amountCents: adjustment.amountCents,
        journalId: journal.id,
        reason: adjustment.reason,
        explanation: adjustment.explanation,
        actorUserId: actor.userId,
        invoiceId: rectification?.id ?? null,
        createdAt: now
      }
    });
    const { outstandingCents } = await tx.entityDebt.findUniqueOrThrow({ where: { id: debt.id }, select: { outstandingCents: true } });
    // Si con esto la entidad ya no debe nada, «Descontad toda la deuda» se quita sola (decisión 202). La suspensión por deuda vencida no: la levanta el Super-Admin.
    if (outstandingCents === 0) await clearFullDeductionIfSettledInTx(tx, debt.organizationId);
    await writeAudit(tx, {
      ...who,
      organizationId: debt.organizationId,
      action: writtenOff ? 'entity_debt.written_off' : 'entity_debt.forgiven',
      targetType: 'EntityDebt',
      targetId: String(debt.id),
      metadata: { initiativeId: debt.initiativeId, origin: debt.origin, reason: adjustment.reason, amountCents: adjustment.amountCents, outstandingCents, journalId: journal.id, rectification: rectification?.invoiceNumber ?? null, explanation: adjustment.explanation }
    });
    await queueDebtAdjustedNotice(tx, debt, { kind: 'REDUCED', amountCents: adjustment.amountCents, outstandingCents, writtenOff }, adjustment.explanation, now);
    return { action: 'REDUCE', outstandingCents, rectificationNumber: rectification?.invoiceNumber ?? null };
  });
}
