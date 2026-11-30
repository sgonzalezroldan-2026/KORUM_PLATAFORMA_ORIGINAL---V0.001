'use server';

import { z } from 'zod';
import type { VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { requireVerifiedSuperadmin } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { announceClosure, cancelClosure, decideSuspendedFunds, liftSuspension, openBlockedCopy, releaseSuspendedFund, StandingRejectedError, suspendEntity, type StandingResult } from '@/services/admin/entity-standing.service';
import { KybReviewRejectedError, releaseOrganizationCif, reviewKyb } from '@/services/admin/kyb-review.service';
import { addOrganizationCategory, OrgAdminRejectedError, saveOrganizationTariffs, setOrganizationCategoryRule } from '@/services/admin/org-admin.service';
import { saveOrganizationGoalCap } from '@/services/admin/goal-cap.service';

/**
 * Acciones de la ficha 360º (Sprint 5.2). Todas piden el Super-Admin verificado (TOTP de hace menos de 10 minutos) y la entidad sale del identificador
 * de la propia acción: quien actúa siempre sale de la sesión. Las respuestas no cuentan la causa de un rechazo: solo qué campo está mal o si hay que
 * volver a pasar el segundo factor.
 */

export type EntityActionResult =
  | { status: 'DONE'; detail?: string }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: string; fields: string[] };

const organizationId = z.string().trim().min(1).max(80);

async function run(operation: string, work: (actor: VerifiedSuperadminActor) => Promise<string | void>): Promise<EntityActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin(operation);
    const detail = await work(actor);
    return detail ? { status: 'DONE', detail } : { status: 'DONE' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof OrgAdminRejectedError || error instanceof KybReviewRejectedError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

const withOrganization = z.object({ organizationId });

/** Verificar o devolver los documentos del titular. El cuerpo de la decisión lo valida el servicio (`kybReviewSchema`). */
export async function reviewKybAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = withOrganization.extend({ review: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('kyb.review', async (actor) => (await reviewKyb(getPrisma(), actor, parsed.data.organizationId, parsed.data.review)).decision);
}

export async function releaseCifAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = withOrganization.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('kyb.release_cif', (actor) => releaseOrganizationCif(getPrisma(), actor, parsed.data.organizationId));
}

export async function saveTariffsAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = withOrganization.extend({ tariffs: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('organization.tariffs_update', (actor) => saveOrganizationTariffs(getPrisma(), actor, parsed.data.organizationId, parsed.data.tariffs));
}

/** Meta máxima propia de la entidad (Sprint 5.18b, decisión 146): vacía, sigue la global. El cuerpo lo valida el servicio (`goalCapInputSchema`). */
export async function saveOrgGoalCapAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = withOrganization.extend({ goalCap: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('organization.goal_cap_update', async (actor) => {
    await saveOrganizationGoalCap(getPrisma(), actor, parsed.data.organizationId, parsed.data.goalCap);
  });
}

export async function setCategoryRuleAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = withOrganization.extend({ category: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('organization.category_rule', (actor) => setOrganizationCategoryRule(getPrisma(), actor, parsed.data.organizationId, parsed.data.category));
}

export async function addCategoryAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = withOrganization.extend({ category: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('organization.category_add', (actor) => addOrganizationCategory(getPrisma(), actor, parsed.data.organizationId, parsed.data.category));
}

/**
 * Suspensión y cierre (Sprint 5.10d, decisiones 56, 96, 97 y 99): suspender la entidad o una campaña, levantarlo, decidir el dinero de lo suspendido, anunciar o
 * anular el cierre y abrir la copia bloqueada de una entidad cerrada. Los avisos a quienes firman y al email general salen al momento.
 */
async function runStanding(operation: string, work: (actor: VerifiedSuperadminActor) => Promise<StandingResult>): Promise<EntityActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin(operation);
    const result = await work(actor);
    dispatchOutboxSoon(getPrisma(), result.outbox, 'outbox-after-entity-standing');
    return result.detail ? { status: 'DONE', detail: result.detail } : { status: 'DONE' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof StandingRejectedError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

export async function suspendEntityAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.suspend', (actor) => suspendEntity(getPrisma(), actor, payload));
}

export async function liftSuspensionAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.suspension_lift', (actor) => liftSuspension(getPrisma(), actor, payload));
}

export async function decideSuspendedFundsAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.suspension_funds', (actor) => decideSuspendedFunds(getPrisma(), actor, payload));
}

/** Dejar que una entidad suspendida liquide su Fondo de actividades (decisión 100). */
export async function releaseSuspendedFundAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.suspension_fund_release', (actor) => releaseSuspendedFund(getPrisma(), actor, payload));
}

export async function announceClosureAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.closure_announce', (actor) => announceClosure(getPrisma(), actor, payload));
}

export async function cancelClosureAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.closure_cancel', (actor) => cancelClosure(getPrisma(), actor, payload));
}

export async function openBlockedCopyAction(payload: unknown): Promise<EntityActionResult> {
  return runStanding('organization.blocked_copy_open', (actor) => openBlockedCopy(getPrisma(), actor, payload));
}
