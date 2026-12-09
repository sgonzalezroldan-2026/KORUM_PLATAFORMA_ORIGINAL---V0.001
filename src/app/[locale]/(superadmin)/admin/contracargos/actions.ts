'use server';

import { z } from 'zod';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { ChargebackReviewOutcomeKey } from '@/core/finance/chargeback-case-review-rules';
import type { ChargebackOutcomeKey } from '@/core/finance/chargeback-review-rules';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { ChargebackReviewError, markReviewReturnTransferred, reviewChargebackCase, type ChargebackReviewRejection } from '@/services/admin/chargeback-case-reviews.service';
import { ChargebackDecisionError, resolveChargebackCase, type ChargebackDecisionRejection } from '@/services/admin/chargeback-cases.service';
import { HeldRefundReviewInputError, reviewHeldRefund } from '@/services/admin/held-refunds.service';
import type { HeldRefundBlock, PartialRefundReviewOutcome } from '@/core/finance/partial-refund-review-rules';
import { HeldRefundError, type HeldRefundRejection } from '@/services/payments/partial-refund-review';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';

/**
 * Cerrar un caso de contracargo (Sprint 5.19b, decisión 53): ganado ante el banco, lo asume KORUM o se reclama a la entidad. Pide el Super-Admin verificado (TOTP
 * de hace menos de 10 minutos); quien actúa sale de la sesión. La respuesta no cuenta más de lo necesario: hecho, volver a pasar el segundo factor o qué está mal.
 */

export type ChargebackDecisionActionResult =
  | { status: 'DONE'; outcome: ChargebackOutcomeKey; entityNotified: boolean }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: ChargebackDecisionRejection; fields: string[] };

const input = z.object({ caseId: z.number().int().positive().max(2_147_483_647), decision: z.unknown() }).strict();

export async function resolveChargebackCaseAction(payload: unknown): Promise<ChargebackDecisionActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('chargeback.resolve');
    const parsed = input.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const db = getPrisma();
    // La factura de la comisión de PAYCOMET reclamada (decisión 225) necesita el NIF emisor, que se lee antes de abrir la transacción.
    const invoicing = await loadInvoicingContext(db);
    const result = await resolveChargebackCase(db, actor, parsed.data.caseId, parsed.data.decision, new Date(), await currentRequestMeta(), { invoicing });
    return { status: 'DONE', outcome: result.outcome, entityNotified: result.entityNotified };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ChargebackDecisionError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

export type HeldRefundReviewActionResult =
  | { status: 'DONE'; outcome: PartialRefundReviewOutcome; noticesSettled: number }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: HeldRefundRejection; block: HeldRefundBlock | null };

const heldInput = z.object({ contributionId: z.number().int().positive().max(2_147_483_647), review: z.unknown() }).strict();

/**
 * Liberar o anular una devolución parcial retenida (Sprint 5.19c, N27): con el Super-Admin verificado y una nota, que queda en la auditoría. Anularla asienta en
 * la misma operación los avisos de PAYCOMET que esperaban; si uno no se puede asentar, no cambia nada y se dice.
 */
export async function reviewHeldRefundAction(payload: unknown): Promise<HeldRefundReviewActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('payment.review_held_refund');
    const parsed = heldInput.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const db = getPrisma();
    // El NIF emisor se lee antes de abrir la transacción (necesita otra conexión), como en el webhook.
    const invoicing = await loadInvoicingContext(db);
    const result = await reviewHeldRefund(db, actor, parsed.data.contributionId, parsed.data.review, new Date(), await currentRequestMeta(), { invoicing });
    return { status: 'DONE', outcome: result.outcome, noticesSettled: result.noticesSettled };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof HeldRefundReviewInputError) return { status: 'INVALID_INPUT' };
    if (error instanceof HeldRefundError) return { status: 'REJECTED', reason: error.reason, block: error.block };
    throw error;
  }
}

export type ChargebackReviewActionResult =
  | { status: 'DONE'; outcome: ChargebackReviewOutcomeKey; forgivenCents: number; returnCents: number; entityNotified: boolean }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: ChargebackReviewRejection; fields: string[] };

const reviewInput = z.object({ caseId: z.number().int().positive().max(2_147_483_647), review: z.unknown() }).strict();

/**
 * Volver a revisar un caso cerrado que se reclamó a la entidad (Sprint 5.20c3c, N35): se mantiene o a favor de la entidad, una sola vez. Con el Super-Admin
 * verificado (TOTP de hace menos de 10 minutos) y una explicación que recibe la entidad.
 */
export async function reviewChargebackCaseAction(payload: unknown): Promise<ChargebackReviewActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('chargeback.review');
    const parsed = reviewInput.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const db = getPrisma();
    // La rectificativa de la comisión de PAYCOMET perdonada (decisión 225) necesita el NIF emisor, que se lee antes de abrir la transacción.
    const invoicing = await loadInvoicingContext(db);
    const result = await reviewChargebackCase(db, actor, parsed.data.caseId, parsed.data.review, new Date(), await currentRequestMeta(), { invoicing });
    return { status: 'DONE', outcome: result.outcome, forgivenCents: result.forgivenCents, returnCents: result.returnCents, entityNotified: result.entityNotified };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ChargebackReviewError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

export type ReviewReturnActionResult =
  | { status: 'DONE'; transferredCents: number; entityNotified: boolean }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: ChargebackReviewRejection; fields: string[] };

const returnInput = z.object({ reviewId: z.number().int().positive().max(2_147_483_647), transfer: z.unknown() }).strict();

/** Marcar hecha la transferencia de KORUM a la entidad tras una revisión a su favor, con la referencia que se verá en su banco y el segundo factor reciente. */
export async function markReviewReturnAction(payload: unknown): Promise<ReviewReturnActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('chargeback.review_return');
    const parsed = returnInput.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const result = await markReviewReturnTransferred(getPrisma(), actor, parsed.data.reviewId, parsed.data.transfer, new Date(), await currentRequestMeta());
    return { status: 'DONE', transferredCents: result.transferredCents, entityNotified: result.entityNotified };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ChargebackReviewError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}
