'use server';

import { z } from 'zod';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { decideReferralExemption, ReferralExemptionError, type ReferralExemptionRejection } from '@/services/admin/referral-exemptions.service';

/**
 * Cambiar el importe de una exención por recomendación concedida y sin usar, o anularla (Sprint 5.25e, decisión 84), desde la ficha 360º de la entidad que recomendó.
 * Pide el Super-Admin verificado (segundo factor de hace menos de 10 minutos); quien actúa sale de la sesión y el servidor lo comprueba todo con la entidad bloqueada.
 */

export type ReferralExemptionActionResult =
  | { status: 'DONE' }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: ReferralExemptionRejection; fields: string[] };

const input = z.object({ referralId: z.number().int().positive().max(2_147_483_647), decision: z.unknown() }).strict();

export async function decideReferralExemptionAction(payload: unknown): Promise<ReferralExemptionActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('referral_exemption.decide');
    const parsed = input.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    await decideReferralExemption(getPrisma(), actor, parsed.data.referralId, parsed.data.decision, new Date(), await currentRequestMeta());
    return { status: 'DONE' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ReferralExemptionError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}
