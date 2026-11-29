'use server';

import { z } from 'zod';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { requireVerifiedSuperadmin } from '@/lib/auth/session';
import { revalidatePortal } from '@/lib/portal/revalidate-portal';
import { getPrisma } from '@/lib/prisma';
import { decideExemptReview, ExemptReviewDecisionError, type ExemptReviewRejection } from '@/services/admin/exempt-review-admin.service';

/**
 * Decidir una campaña al 0 % en revisión (Sprint 5.18a3, decisiones 138 y 139): aprobarla (se publica en el acto, con el sello) o rechazarla con un motivo de
 * la lista y su explicación. Pide el Super-Admin verificado (TOTP de hace menos de 10 minutos); quien actúa sale de la sesión. La respuesta no cuenta más de lo
 * necesario: hecho (y si se pudo publicar), volver a pasar el segundo factor o qué campo está mal.
 */

export type ExemptDecisionActionResult =
  | { status: 'DONE'; decision: 'APPROVED' | 'REJECTED'; published: boolean; failure: string | null }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: ExemptReviewRejection; fields: string[] };

const input = z.object({ reviewId: z.number().int().positive().max(2_147_483_647), decision: z.unknown() }).strict();

export async function decideExemptReviewAction(payload: unknown): Promise<ExemptDecisionActionResult> {
  try {
    // Primero quién actúa (y su rastro si no es el Super-Admin verificado); después, qué manda.
    const actor = await requireVerifiedSuperadmin('exempt_review.decide');
    const parsed = input.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const db = getPrisma();
    const result = await decideExemptReview(db, actor, parsed.data.reviewId, parsed.data.decision);
    if (result.decision === 'APPROVED' && result.outcome.published) {
      const review = await db.exemptCampaignReview.findUnique({ where: { id: parsed.data.reviewId }, select: { organization: { select: { slug: true } } } });
      if (review) revalidatePortal(review.organization.slug);
    }
    return result.decision === 'APPROVED'
      ? { status: 'DONE', decision: 'APPROVED', published: result.outcome.published, failure: result.outcome.failure }
      : { status: 'DONE', decision: 'REJECTED', published: false, failure: null };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ExemptReviewDecisionError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}
