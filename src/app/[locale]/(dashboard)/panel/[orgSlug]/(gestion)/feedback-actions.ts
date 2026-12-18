'use server';

import { campaignFeedbackSchema } from '@/core/measure/campaign-feedback-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { getSessionActor } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { authorizeTenant, ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';
import { answerCampaignFeedback } from '@/services/panel/campaign-feedback.service';

/**
 * Respuesta a «¿Cómo ha ido?» (Sprint 5.26, R-28; decisión 265). La entidad sale de su `orgSlug` y la guarda de siempre (`authorizeTenant`) deja contestar solo a quien firma por ella;
 * la campaña tiene que ser de esa entidad. También con la entidad suspendida: no mueve nada de dinero ni cambia nada suyo.
 */
export type CampaignFeedbackActionResult = { status: 'OK' } | { status: 'ERROR'; reason: 'INVALID' | 'FORBIDDEN' | 'NOT_FOUND' };

export async function answerCampaignFeedbackAction(orgSlug: string, payload: unknown): Promise<CampaignFeedbackActionResult> {
  const parsed = campaignFeedbackSchema.safeParse(payload);
  if (!parsed.success) return { status: 'ERROR', reason: 'INVALID' };
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, orgSlug);
  const actor = await getSessionActor();
  if (!organizationId || actor.kind !== 'user') return { status: 'ERROR', reason: 'FORBIDDEN' };
  try {
    await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'panel.campaign_feedback', targetType: 'Initiative', targetId: parsed.data.initiativeId });
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
  try {
    const result = await answerCampaignFeedback(db, actor, organizationId, parsed.data, new Date());
    return result === 'NOT_FOUND' ? { status: 'ERROR', reason: 'NOT_FOUND' } : { status: 'OK' };
  } catch (error) {
    if (error instanceof ResourceNotFoundError) return { status: 'ERROR', reason: 'NOT_FOUND' };
    throw error;
  }
}
