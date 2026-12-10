'use server';

import { z } from 'zod';
import { splitResolutionSchema } from '@/core/admin/console-support-rules';
import { SelfBoostNotAllowedError } from '@/core/finance/self-boost';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { currentRequestMeta, getSessionActor, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { getInitiativePopup } from '@/repositories/console.repository';
import { TenantAccessError } from '@/repositories/tenant-guard';
import { requeueFailedEmails, resolveOpsAlertById, resolveOpsAlertWithNote, resolveStuckInvoice, resolveStuckRefund } from '@/services/admin/console-alerts.service';
import { resolveSplitToResolve } from '@/services/admin/payout-review.service';
import { GatewayCoverError, setGatewayCover, type GatewayCoverRejection } from '@/services/admin/gateway-cover.service';
import type { InitiativePopupView } from '@/services/admin/initiative-popup';
import { armSelfBoost, disarmSelfBoost, fixNegativeReturnTariff, TariffFixNotNeededError } from '@/services/admin/self-boost.service';
import { InvoiceNotAllowedError } from '@/services/invoicing/invoice.service';
import { decideSponsorChargebackInvoice, SPONSOR_INVOICE_DECISIONS, SponsorInvoiceDecisionError, type SponsorInvoiceDecisionErrorCode } from '@/services/invoicing/sponsor-chargeback-invoice';
import { DebtRefundNotAllowedError, resolveStuckDebtRefund } from '@/services/debts/debt-payment-refunds';
import { RefundNotAllowedError } from '@/services/payments/payment-reversals';
import { reviewStuckNotice, StuckNoticeReviewError, undoStuckNoticeReview, type StuckNoticeReplay } from '@/services/admin/stuck-notices.service';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';

/**
 * Acciones de la consola del Super-Admin (Sprint 5.1). Quien actúa sale siempre de la sesión y la página es dinámica, así que el cliente se limita
 * a recargarla. Las respuestas no cuentan nada de la causa de un rechazo (un 403 genérico): solo dicen si hay que volver a pasar el segundo factor.
 */

export type AlertActionResult = { status: 'RESOLVED' | 'NOT_OPEN' | 'USE_RESOLVER' | 'FORBIDDEN' | 'INVALID' | 'REAUTH_REQUIRED' | 'NOT_ALLOWED' };

const alertInput = z.object({ alertId: z.string().trim().min(1).max(40) });

export async function resolveAlertAction(payload: unknown): Promise<AlertActionResult> {
  const parsed = alertInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  try {
    return await resolveOpsAlertById(getPrisma(), await getSessionActor(), parsed.data.alertId);
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'FORBIDDEN' };
    throw error;
  }
}

const positiveId = z.number().int().positive().max(2_147_483_647);
const stuckInput = z.discriminatedUnion('kind', [
  // Las dos respuestas de una devolución exigen haberla comprobado en PAYCOMET con el pedido y el importe a la vista (Sprint 5.20c3c, N67): «no se hizo» la vuelve
  // a pedir, y si PAYCOMET sí la había hecho saldría dos veces.
  z.object({ kind: z.literal('REFUND'), contributionId: positiveId, refunded: z.boolean(), checkedInPaycomet: z.literal(true) }),
  // Lo que sobró de un pago de deuda (Sprint 5.20c2).
  z.object({ kind: z.literal('DEBT_REFUND'), paymentId: positiveId, refunded: z.boolean(), checkedInPaycomet: z.literal(true) }),
  z.object({ kind: z.literal('INVOICE_RETRY'), invoiceId: positiveId }),
  z.object({ kind: z.literal('INVOICE_REGISTERED'), invoiceId: positiveId, status: z.enum(['ACCEPTED', 'ACCEPTED_WITH_ERRORS', 'REJECTED']), providerReference: z.string().trim().max(120).nullable() })
]);

/** Devolución o factura de resultado desconocido. Pide el Super-Admin verificado (TOTP de hace menos de 10 minutos). */
export async function resolveStuckAction(payload: unknown): Promise<AlertActionResult> {
  const parsed = stuckInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  const input = parsed.data;
  try {
    const db = getPrisma();
    const actor = await requireVerifiedSuperadmin(input.kind === 'REFUND' || input.kind === 'DEBT_REFUND' ? 'payment.resolve_unknown_refund' : 'invoice.resolve_unknown');
    if (input.kind === 'REFUND') await resolveStuckRefund(db, actor, input.contributionId, input.refunded);
    else if (input.kind === 'DEBT_REFUND') await resolveStuckDebtRefund(db, actor, input.paymentId, input.refunded);
    else if (input.kind === 'INVOICE_RETRY') await resolveStuckInvoice(db, actor, input.invoiceId, { registered: false });
    else await resolveStuckInvoice(db, actor, input.invoiceId, { registered: true, status: input.status, providerReference: input.providerReference?.length ? input.providerReference : null });
    return { status: 'RESOLVED' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof RefundNotAllowedError || error instanceof DebtRefundNotAllowedError || error instanceof InvoiceNotAllowedError) return { status: 'NOT_ALLOWED' };
    throw error;
  }
}

export type RequeueActionResult = { status: 'REQUEUED'; requeued: number; skipped: number } | { status: 'NOT_OPEN' | 'NOT_REQUEUEABLE' | 'FORBIDDEN' | 'INVALID' };

/** «Volver a poner en cola» los mensajes fallidos de una plantilla (Sprint 5.2). Basta el Super-Admin con su segundo factor de esta sesión: no mueve dinero. */
export async function requeueEmailsAction(payload: unknown): Promise<RequeueActionResult> {
  const parsed = alertInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  try {
    return await requeueFailedEmails(getPrisma(), await getSessionActor(), parsed.data.alertId);
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'FORBIDDEN' };
    throw error;
  }
}

export type PopupLoadResult = { status: 'OK'; view: InitiativePopupView } | { status: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID' };

const popupInput = z.object({ initiativeId: positiveId });

/** Datos de la ficha ejecutiva de una iniciativa. La pantalla los pide al pulsar una fila de las tablas. */
export async function loadInitiativePopupAction(payload: unknown): Promise<PopupLoadResult> {
  const parsed = popupInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  try {
    const view = await getInitiativePopup(getPrisma(), await getSessionActor(), parsed.data.initiativeId);
    return view ? { status: 'OK', view } : { status: 'NOT_FOUND' };
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'FORBIDDEN' };
    throw error;
  }
}

export type BoostActionResult = { status: 'ARMED' | 'DISARMED'; capCents: number; gapCents: number } | { status: 'NO_ROOM' | 'NOT_ALLOWED' | 'REAUTH_REQUIRED' | 'INVALID' };

const boostInput = z.object({ initiativeId: positiveId, armed: z.boolean() });

/**
 * Auto-Impulso (Sprint 5.21, decisión 239): armarlo o desarmarlo en silencio. No mueve dinero ahora, pero decide una bonificación sobre la comisión de KORUM al
 * cerrar la campaña, así que pide el Super-Admin verificado (TOTP de hace menos de 10 minutos).
 */
export async function setSelfBoostAction(payload: unknown): Promise<BoostActionResult> {
  const parsed = boostInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  const { initiativeId, armed } = parsed.data;
  try {
    const actor = await requireVerifiedSuperadmin(armed ? 'selfboost.arm' : 'selfboost.disarm');
    const result = armed ? await armSelfBoost(getPrisma(), actor, initiativeId) : await disarmSelfBoost(getPrisma(), actor, initiativeId);
    return { status: result.armed ? 'ARMED' : 'DISARMED', capCents: result.capCents, gapCents: result.gapCents };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof SelfBoostNotAllowedError) return { status: error.reason === 'NO_ROOM' ? 'NO_ROOM' : 'NOT_ALLOWED' };
    throw error;
  }
}

export type FixActionResult = { status: 'FIXED'; organizationChanged: boolean } | { status: 'NOTHING_TO_FIX' | 'REAUTH_REQUIRED' | 'INVALID' };

const fixInput = z.object({ initiativeId: positiveId });

/** Corrección de tarifas en 1 clic, solo con lo no prometido (decisión del promotor, 2026-11-11). Cambia precios: pide el Super-Admin verificado. */
export async function fixTariffAction(payload: unknown): Promise<FixActionResult> {
  const parsed = fixInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  try {
    const actor = await requireVerifiedSuperadmin('tariff.fix_negative_return');
    const plan = await fixNegativeReturnTariff(getPrisma(), actor, parsed.data.initiativeId);
    return { status: 'FIXED', organizationChanged: Object.keys(plan.organization).length > 0 };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof TariffFixNotNeededError) return { status: 'NOTHING_TO_FIX' };
    throw error;
  }
}

export type NoteResolveResult = { status: 'RESOLVED' | 'NOT_OPEN' | 'NOT_ALLOWED' | 'INVALID' | 'FORBIDDEN' };

/** Cierra con una nota una alerta de dinero que solo se arregla con Paycomet (`PAYOUT_BLOCKED`, `ACTIVITY_FUND_WINDOW`): sin nota no se cierra (Sprint 5.3). */
export async function resolveAlertWithNoteAction(payload: unknown): Promise<NoteResolveResult> {
  try {
    return await resolveOpsAlertWithNote(getPrisma(), await getSessionActor(), payload);
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'FORBIDDEN' };
    throw error;
  }
}

export type SplitActionResult = { status: 'RESOLVED'; done: boolean } | { status: 'NOT_SENDING' | 'INVALID' | 'REAUTH_REQUIRED' };

/**
 * Reparto de resultado desconocido (campaña o Fondo de actividades): una persona ya ha comprobado en Paycomet qué pasó. Mueve dinero en el libro mayor, así que pide
 * el Super-Admin verificado (TOTP de hace menos de 10 minutos).
 */
export async function resolveSplitAction(payload: unknown): Promise<SplitActionResult> {
  const parsed = splitResolutionSchema.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  try {
    const actor = await requireVerifiedSuperadmin(parsed.data.kind === 'CAMPAIGN' ? 'payout.resolve_unknown_split' : 'activity_fund.resolve_unknown_split');
    return await resolveSplitToResolve(getPrisma(), actor, parsed.data);
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
}

export type GatewayCoverActionResult = { status: 'DONE' | 'UNCHANGED' | 'REAUTH_REQUIRED' } | { status: GatewayCoverRejection; fields: string[] };

/**
 * «KORUM cubre la pasarela» (Sprint 5.20a2, decisión 174): pone o quita la marca en una campaña con presupuesto publicada y sin liquidación pedida. Cambia lo que
 * paga KORUM: pide el Super-Admin verificado. El cuerpo (campaña, marca vista y explicación) lo valida el servicio.
 */
export async function setGatewayCoverAction(payload: unknown): Promise<GatewayCoverActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('initiative.gateway_cover');
    return { status: (await setGatewayCover(getPrisma(), actor, payload, new Date(), await currentRequestMeta())) ? 'DONE' : 'UNCHANGED' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof GatewayCoverError) return { status: error.reason, fields: error.fields };
    throw error;
  }
}

export type SponsorInvoiceActionResult = { status: 'DONE' | 'INVALID' | 'REAUTH_REQUIRED' | SponsorInvoiceDecisionErrorCode };

const sponsorInvoiceInput = z.object({ alertId: z.string().trim().min(1).max(40), decision: z.enum(SPONSOR_INVOICE_DECISIONS) });

/**
 * Factura de la gestión de un comercio con contracargo (Sprint 5.20b, decisión 182): «anular la factura» si el banco indica fraude, o «mantenerla». Pide el
 * Super-Admin verificado (segundo factor de hace menos de 10 minutos) y queda en la auditoría.
 */
export async function decideSponsorInvoiceAction(payload: unknown): Promise<SponsorInvoiceActionResult> {
  const parsed = sponsorInvoiceInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  try {
    const actor = await requireVerifiedSuperadmin('invoice.chargeback_decision');
    await decideSponsorChargebackInvoice(getPrisma(), actor, parsed.data.alertId, parsed.data.decision, new Date(), await currentRequestMeta());
    return { status: 'DONE' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof SponsorInvoiceDecisionError) return { status: error.code };
    throw error;
  }
}

export type StuckNoticeActionResult = { status: 'REVIEWED' | 'NOT_STUCK' | 'REAUTH_REQUIRED' } | { status: 'INVALID'; fields: string[] };

const stuckNoticeInput = z.object({ eventId: positiveId, review: z.unknown() });

/**
 * Aviso de PAYCOMET que no se puede asentar (Sprint 5.20c3c, N48): el Super-Admin lo comprueba en PAYCOMET y lo da por revisado con una nota. No mueve dinero, pero
 * deja fuera de la conciliación un aviso del banco: pide el Super-Admin verificado (segundo factor de hace menos de 10 minutos) y queda en la auditoría.
 */
export async function reviewStuckNoticeAction(payload: unknown): Promise<StuckNoticeActionResult> {
  const parsed = stuckNoticeInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID', fields: [] };
  try {
    const actor = await requireVerifiedSuperadmin('payment.review_stuck_notice');
    await reviewStuckNotice(getPrisma(), actor, parsed.data.eventId, parsed.data.review, new Date(), await currentRequestMeta());
    return { status: 'REVIEWED' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof StuckNoticeReviewError) return error.reason === 'INVALID' ? { status: 'INVALID', fields: error.fields } : { status: 'NOT_STUCK' };
    throw error;
  }
}

export type UndoNoticeReviewActionResult = { status: 'UNDONE'; replay: StuckNoticeReplay } | { status: 'NOT_REVIEWED' | 'REAUTH_REQUIRED' } | { status: 'INVALID'; fields: string[] };

const undoNoticeInput = z.object({ eventId: positiveId, undo: z.unknown() });

/**
 * Deshacer la revisión de un aviso de PAYCOMET dado por revisado por error (Sprint 5.20c3d, decisión 228) y volver a asentarlo: con el Super-Admin verificado
 * (segundo factor de hace menos de 10 minutos) y una nota, que queda en la auditoría. Dice si se asentó o si vuelve a fallar (con su alerta abierta).
 */
export async function undoStuckNoticeReviewAction(payload: unknown): Promise<UndoNoticeReviewActionResult> {
  const parsed = undoNoticeInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID', fields: [] };
  try {
    const actor = await requireVerifiedSuperadmin('payment.undo_notice_review');
    const db = getPrisma();
    // Una devolución que se vuelve a asentar puede emitir su rectificativa: el NIF emisor se lee antes de abrir la transacción.
    const invoicing = await loadInvoicingContext(db);
    const result = await undoStuckNoticeReview(db, actor, parsed.data.eventId, parsed.data.undo, new Date(), await currentRequestMeta(), { invoicing });
    return { status: 'UNDONE', replay: result.replay };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof StuckNoticeReviewError) return error.reason === 'INVALID' ? { status: 'INVALID', fields: error.fields } : { status: 'NOT_REVIEWED' };
    throw error;
  }
}
