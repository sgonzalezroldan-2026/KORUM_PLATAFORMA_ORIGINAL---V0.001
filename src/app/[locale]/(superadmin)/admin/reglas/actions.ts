'use server';

import { z } from 'zod';
import type { EntityActionResult } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { acknowledgePricingAlert, addGlobalCategory, GlobalRulesRejectedError, saveGlobalRules, saveMedals, setGlobalCategoryRule } from '@/services/admin/global-rules.service';
import { saveGlobalGoalCap } from '@/services/admin/goal-cap.service';
import { saveChargebackFee } from '@/services/admin/chargeback-fee.service';
import { saveRefundFee, saveRiskThresholds } from '@/services/admin/paycomet-costs.service';
import { saveGlobalExemptSlotsCap } from '@/services/admin/exempt-slots-cap.service';
import { saveDebtRules } from '@/services/admin/debt-rules.service';
import { saveReferralProgram } from '@/services/admin/referral-program.service';

/**
 * Acciones del motor de reglas globales (Sprint 5.3). Todas piden el Super-Admin verificado (TOTP de hace menos de 10 minutos): cambian lo que cobra la
 * plataforma. Quien actúa sale de la sesión. Las respuestas no cuentan la causa de un rechazo más allá de qué campo está mal, que otra persona guardó
 * antes (`STALE`) o si hay que volver a pasar el segundo factor. Devuelven la misma forma que las de la ficha 360º para reutilizar su aviso de resultado.
 */

async function run(operation: string, work: (actor: VerifiedSuperadminActor, meta: RequestMeta) => Promise<string | void>): Promise<EntityActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin(operation);
    const detail = await work(actor, await currentRequestMeta());
    return detail ? { status: 'DONE', detail } : { status: 'DONE' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof GlobalRulesRejectedError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

const updatedAt = z.string().datetime();
/** Las reglas que se veían, en un texto estable (`rulesVersionOf`): el guardado compara valores, no fechas. */
const version = z.string().min(2).max(4_000);

export async function saveRulesAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = z.object({ rules: z.unknown(), expectedVersion: version }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('rules.global_update', async (actor, meta) => {
    const result = await saveGlobalRules(getPrisma(), actor, parsed.data.rules, parsed.data.expectedVersion, new Date(), meta);
    // La pantalla dice a cuántas entidades se les ha aplicado el cambio (las que no tienen tarifa propia).
    return `${result.changed}:${result.organizationsUpdated}`;
  });
}

export async function saveMedalsAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = z.object({ medals: z.unknown(), expectedUpdatedAt: updatedAt }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('rules.medals_update', (actor, meta) => saveMedals(getPrisma(), actor, parsed.data.medals, parsed.data.expectedUpdatedAt, new Date(), meta));
}

export async function addGlobalCategoryAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = z.object({ category: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('rules.category_add', (actor, meta) => addGlobalCategory(getPrisma(), actor, parsed.data.category, new Date(), meta));
}

export async function setGlobalCategoryRuleAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = z.object({ category: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('rules.category_rule', (actor, meta) => setGlobalCategoryRule(getPrisma(), actor, parsed.data.category, new Date(), meta));
}

/** «Aceptar y registrar» un aviso de precios: el aviso tal y como se vio (código, huella y fuente) y una nota obligatoria. */
export async function acknowledgePricingAlertAction(payload: unknown): Promise<EntityActionResult> {
  const parsed = z.object({ target: z.unknown(), note: z.unknown() }).safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  return run('pricing.acknowledge', async (actor, meta) => {
    await acknowledgePricingAlert(getPrisma(), actor, parsed.data.target, parsed.data.note, new Date(), meta);
  });
}

/** Meta máxima global (Sprint 5.18b, decisiones 77 y 146): vacía, sin límite. El cuerpo lo valida el servicio (`goalCapInputSchema`). */
export async function saveGlobalGoalCapAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.goal_cap_update', async (actor, meta) => {
    await saveGlobalGoalCap(getPrisma(), actor, payload, new Date(), meta);
  });
}

/** Tasa por contracargo de PAYCOMET (Sprint 5.19b, decisión 72). El cuerpo lo valida el servicio (`chargebackFeeInputSchema`). */
export async function saveChargebackFeeAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.chargeback_fee_update', async (actor, meta) => {
    await saveChargebackFee(getPrisma(), actor, payload, new Date(), meta);
  });
}

/** Coste por devolución de PAYCOMET (Sprint 5.20a3, decisión 175). El cuerpo lo valida el servicio (`refundFeeInputSchema`). */
export async function saveRefundFeeAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.refund_fee_update', async (actor, meta) => {
    await saveRefundFee(getPrisma(), actor, payload, new Date(), meta);
  });
}

/** Avisos de riesgo de contracargos y devoluciones (Sprint 5.20a3, decisiones 176 a 178). El cuerpo lo valida el servicio (`riskThresholdsInputSchema`). */
export async function saveRiskThresholdsAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.risk_alerts_update', async (actor, meta) => {
    await saveRiskThresholds(getPrisma(), actor, payload, new Date(), meta);
  });
}

/** Deudas de las entidades con KORUM (Sprint 5.20c, decisión 191): plazo, cobro entero, importe pequeño y porcentajes. El cuerpo lo valida el servicio (`debtRulesInputSchema`). */
export async function saveDebtRulesAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.debt_rules_update', async (actor, meta) => {
    await saveDebtRules(getPrisma(), actor, payload, new Date(), meta);
  });
}

/** Campañas al 0 % por curso (Sprint 5.20a2, decisiones 166 y 169 a 171). El cuerpo lo valida el servicio (`globalExemptSlotsInputSchema`). */
export async function saveGlobalExemptSlotsAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.exempt_slots_update', async (actor, meta) => {
    await saveGlobalExemptSlotsCap(getPrisma(), actor, payload, new Date(), meta);
  });
}

/** Programa de recomendación (Sprint 5.25e, decisión 84). El cuerpo lo valida el servicio (`referralProgramInputSchema`). */
export async function saveReferralProgramAction(payload: unknown): Promise<EntityActionResult> {
  return run('rules.referral_program_update', async (actor, meta) => {
    await saveReferralProgram(getPrisma(), actor, payload, new Date(), meta);
  });
}
