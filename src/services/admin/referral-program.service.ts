import { z } from 'zod';
import { REFERRAL_EXEMPT_MAX_CENTS, REFERRAL_EXEMPT_MIN_CENTS, REFERRAL_REWARDS_PER_YEAR_MAX, REFERRAL_REWARDS_PER_YEAR_MIN } from '@/core/entity/referral-reward-rules';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { loadReferralProgram, type ReferralProgram } from '@/services/entity/referral-exemption.service';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';

/**
 * Programa de recomendación en el motor de reglas (Sprint 5.25e, decisión 84): encendido o apagado, el importe exento que recibe la entidad que recomienda (100 € de
 * partida) y cuántas recomendaciones se le premian por curso (3 de partida). Vale para las recomendaciones que se decidan desde que se guarda: lo ya concedido conserva
 * su importe y su plazo (lo cambia, una a una, la ficha 360º). **No es una tarifa:** no cambia lo que cobra KORUM por una campaña, así que no mueve «vigentes desde» ni
 * avisa por email. Exige el Super-Admin verificado, bloquea la fila global, no pisa lo que otra persona guardó mientras tanto (`STALE`) y audita el antes y el después.
 */


const programSchema = z
  .object({
    active: z.boolean(),
    cents: z.number().int().min(REFERRAL_EXEMPT_MIN_CENTS).max(REFERRAL_EXEMPT_MAX_CENTS),
    perYear: z.number().int().min(REFERRAL_REWARDS_PER_YEAR_MIN).max(REFERRAL_REWARDS_PER_YEAR_MAX)
  })
  .strict();
export const referralProgramInputSchema = z.object({ program: programSchema, expected: programSchema }).strict();

const SELECT = { referralProgramActive: true, referralExemptCents: true, referralRewardsPerYear: true } as const;
const toProgram = (row: { referralProgramActive: boolean; referralExemptCents: number; referralRewardsPerYear: number }): ReferralProgram => ({
  active: row.referralProgramActive,
  cents: row.referralExemptCents,
  perYear: row.referralRewardsPerYear
});
const same = (a: ReferralProgram, b: ReferralProgram): boolean => a.active === b.active && a.cents === b.cents && a.perYear === b.perYear;

export { loadReferralProgram, type ReferralProgram };

/** Guarda el programa. Devuelve si cambió algo. */
export async function saveReferralProgram(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.referral_program_update', now);
  const parsed = referralProgramInputSchema.safeParse(raw);
  if (!parsed.success) throw new GlobalRulesRejectedError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path.at(-1) ?? 'program')))]);
  const { program, expected } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.referral_program_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const before = toProgram(await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: SELECT }));
    if (!same(before, expected)) throw new GlobalRulesRejectedError('STALE');
    if (same(before, program)) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { referralProgramActive: program.active, referralExemptCents: program.cents, referralRewardsPerYear: program.perYear } });
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.referral_program_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes: { from: { ...before }, to: { ...program } } } });
    return true;
  });
}
