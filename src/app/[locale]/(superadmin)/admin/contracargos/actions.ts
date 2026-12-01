'use server';

import { z } from 'zod';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { ChargebackOutcomeKey } from '@/core/finance/chargeback-review-rules';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { ChargebackDecisionError, resolveChargebackCase, type ChargebackDecisionRejection } from '@/services/admin/chargeback-cases.service';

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
