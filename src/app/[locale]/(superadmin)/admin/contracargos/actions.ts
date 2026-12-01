'use server';

import { z } from 'zod';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { ChargebackOutcomeKey } from '@/core/finance/chargeback-review-rules';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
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
    const result = await resolveChargebackCase(getPrisma(), actor, parsed.data.caseId, parsed.data.decision, new Date(), await currentRequestMeta());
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
