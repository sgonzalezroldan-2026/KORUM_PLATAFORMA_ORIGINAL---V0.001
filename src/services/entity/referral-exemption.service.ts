import { academicYearFor } from '@/core/finance/academic-year';
import { grantExemptionLot, lockOrganizationRow, syncExemptionLots, validityMonths } from '@/core/finance/exemption-lots';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { renewOrganizationQuotas } from '@/core/finance/quota-renewal';
import { REFERRAL_EXEMPT_DEFAULT_CENTS, REFERRAL_REWARDS_PER_YEAR_DEFAULT, inCourseChangeGap, referralExemptionExpiresAt, referralRewardDecision, sameNif, sharesSigner } from '@/core/entity/referral-reward-rules';
import { PUBLISHED_INITIATIVE_WHERE } from '@/core/entity/referral-rules';
import { OPEN_EXIT_STATUSES } from '@/core/entity/standing-rules';
import { notifySigners } from '@/core/jobs/notify';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { QUEUED_TRANSACTION, inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { hasUnsettledOverdueDebt } from '@/repositories/entity-standing';

/**
 * Exención por recomendación (Sprint 5.25e, decisión 84): cuando la entidad recomendada publica su primera iniciativa, la que la recomendó recibe un importe exento
 * para una campaña con presupuesto (una parte `REFERRAL` de sus exenciones, con su plazo), o se anota por qué no. Se decide **una sola vez** por recomendación, con
 * la fila de la entidad que recomendó bloqueada (el tope por curso no se pasa con dos publicaciones a la vez), y nunca hace fallar la publicación: quien publica la
 * llama después de confirmar (`grantReferralExemptionSafely`) y la tarea diaria `QUOTA_RENEWAL` recoge las que se quedaran sin decidir (`sweepReferralExemptions`).
 * Nunca es dinero: es comisión que KORUM deja de cobrar. Las reglas, en `referral-reward-rules.ts`; los cambios del Super-Admin, en `src/services/admin/referral-exemptions.service.ts`.
 */

export type ReferralGrantOutcome =
  | { outcome: 'GRANTED'; referralId: number; lotId: number; cents: number }
  | { outcome: 'NOT_GRANTED'; referralId: number; reason: string }
  /** Sin recomendación, ya decidida o la recomendada aún no ha publicado nada. */
  | { outcome: 'NONE' }
  /** Justo antes del corte del curso: la parte nacería ya caducada. La recoge el barrido del día siguiente, en el curso nuevo. */
  | { outcome: 'RETRY' };

/** El programa de hoy en el motor de reglas: encendido, importe y premios por curso. Sin fila global (una base recién creada), los valores de lanzamiento. */
export interface ReferralProgram {
  active: boolean;
  cents: number;
  perYear: number;
}

export async function loadReferralProgram(db: Db): Promise<ReferralProgram> {
  const row = await db.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: { referralProgramActive: true, referralExemptCents: true, referralRewardsPerYear: true } });
  return {
    active: row?.referralProgramActive ?? true,
    cents: row?.referralExemptCents ?? REFERRAL_EXEMPT_DEFAULT_CENTS,
    perYear: row?.referralRewardsPerYear ?? REFERRAL_REWARDS_PER_YEAR_DEFAULT
  };
}

const SIGNER_SELECT = { userId: true, user: { select: { canonicalEmail: true } } } as const;

async function signersOf(tx: Db, organizationId: string): Promise<Array<{ userId: string; canonicalEmail: string | null }>> {
  // Las mismas personas firmantes que cuentan en el resto de la aplicación: sin cuentas del Super-Admin ni anonimizadas.
  const rows = await tx.organizationMember.findMany({ where: { organizationId, role: { in: [...SIGNER_ROLES] }, user: { isSuperadmin: false, gdprAnonymizedAt: null } }, select: SIGNER_SELECT });
  return rows.map((row) => ({ userId: row.userId, canonicalEmail: row.user.canonicalEmail }));
}

/** Decide la recomendación de `referredOrganizationId` si su entidad ya ha publicado algo. Idempotente: una recomendación ya decidida no cambia. */
export async function grantReferralExemption(db: Db, referredOrganizationId: string, now: Date = new Date()): Promise<ReferralGrantOutcome> {
  const pending = await db.entityReferral.findUnique({ where: { referredOrganizationId }, select: { id: true, rewardStatus: true } });
  if (!pending || pending.rewardStatus !== null) return { outcome: 'NONE' };
  if ((await db.initiative.count({ where: { organizationId: referredOrganizationId, ...PUBLISHED_INITIATIVE_WHERE } })) === 0) return { outcome: 'NONE' };
  // En las dos horas del cambio de curso no se decide nada: ni el tope ni el plazo del curso que acaba deben valer para una publicación que ya es del nuevo.
  if (inCourseChangeGap(now)) return { outcome: 'RETRY' };

  return inTransaction(db, async (tx) => {
    const referral = await tx.entityReferral.findUniqueOrThrow({ where: { id: pending.id }, select: { id: true, referrerOrganizationId: true, referredOrganizationId: true } });
    const referrerId = referral.referrerOrganizationId;
    await lockOrganizationRow(tx, referrerId);
    const current = await tx.entityReferral.findUniqueOrThrow({ where: { id: referral.id }, select: { rewardStatus: true } });
    if (current.rewardStatus !== null) return { outcome: 'NONE' } as const;
    // El curso de la entidad que recomendó al día: la parte nace en el curso vigente y el tope cuenta en él. Una entidad cerrada no se renueva (como en la tarea
    // diaria): su recomendación se decide igual, sin premio.
    const { archivedAt } = await tx.organization.findUniqueOrThrow({ where: { id: referrerId }, select: { archivedAt: true } });
    if (archivedAt === null) await renewOrganizationQuotas(tx, referrerId, academicYearFor(now), now);

    const referrer = await tx.organization.findUniqueOrThrow({ where: { id: referrerId }, select: { archivedAt: true, legalForm: true, cif: true, quotaPeriod: true } });
    const period = referrer.quotaPeriod ?? academicYearFor(now);
    const [referred, config, exit, suspension, debtSuspension, rewardedThisCourse, reciprocal, referrerSigners, referredSigners] = await Promise.all([
      tx.organization.findUniqueOrThrow({ where: { id: referral.referredOrganizationId }, select: { name: true, cif: true } }),
      loadReferralProgram(tx),
      tx.organizationExit.findFirst({ where: { organizationId: referrerId, status: { in: [...OPEN_EXIT_STATUSES, 'CLOSED'] } }, orderBy: { id: 'desc' }, select: { status: true } }),
      // Suspendida entera por algo que no es solo una deuda vencida (decisión 261: con deuda, sí se premia).
      tx.organizationSuspension.count({ where: { organizationId: referrerId, initiativeId: null, liftedAt: null, reason: { not: 'OVERDUE_DEBT' } } }),
      tx.organizationSuspension.count({ where: { organizationId: referrerId, initiativeId: null, liftedAt: null, reason: 'OVERDUE_DEBT' } }),
      tx.entityReferral.count({ where: { referrerOrganizationId: referrerId, rewardStatus: 'GRANTED', rewardPeriod: period } }),
      tx.entityReferral.findFirst({ where: { referrerOrganizationId: referral.referredOrganizationId, referredOrganizationId: referrerId, id: { lt: referral.id } }, select: { id: true } }),
      signersOf(tx, referrerId),
      signersOf(tx, referral.referredOrganizationId)
    ]);

    const decision = referralRewardDecision({
      programActive: config.active,
      rewardedThisCourse,
      rewardsPerYear: config.perYear,
      referrerClosed: referrer.archivedAt !== null || exit?.status === 'CLOSED',
      referrerLeaving: exit !== null && exit.status !== 'CLOSED',
      // La suspensión por deuda solo es «solo por la deuda» mientras quede una deuda vencida sin saldar (el criterio de la decisión 207, `suspendedOnlyForDebt`):
      // si KORUM amplió su plazo o la rebajó y la suspensión sigue, cuenta como cualquier otra.
      referrerSuspended: suspension > 0 || (debtSuspension > 0 && !(await hasUnsettledOverdueDebt(tx, referrerId, now))),
      referrerForProfitSchool: isForProfitSchool(referrer.legalForm),
      sharedSigner: sharesSigner(referrerSigners, referredSigners),
      sameNif: sameNif(referrer.cif, referred.cif),
      reciprocalEarlier: reciprocal !== null
    });

    if (!decision.grant) {
      await tx.entityReferral.update({ where: { id: referral.id }, data: { rewardStatus: 'NOT_GRANTED', rewardReason: decision.reason, rewardDecidedAt: now } });
      await tx.auditLog.create({
        data: { actorType: 'SYSTEM', organizationId: referrerId, action: 'referral.reward_not_granted', targetType: 'EntityReferral', targetId: String(referral.id), metadataJson: { reason: decision.reason, period } }
      });
      return { outcome: 'NOT_GRANTED', referralId: referral.id, reason: decision.reason } as const;
    }

    const months = await validityMonths(tx);
    const expiresAt = referralExemptionExpiresAt(now, period, months);
    if (expiresAt.getTime() <= now.getTime()) return { outcome: 'RETRY' } as const;
    await syncExemptionLots(tx, referrerId, now);
    const lot = await grantExemptionLot(tx, { organizationId: referrerId, kind: 'REFERRAL', source: 'REFERRAL', period, cents: config.cents, startsAt: now, months, expiresAt });
    if (!lot) throw new Error('La exención por recomendación no puede ser de 0 €.');
    // La caché suma lo que queda de las partes vigentes del curso (ya cuadrada por la sincronización de arriba): ahora, también esta.
    await tx.organization.update({ where: { id: referrerId }, data: { referralExemptRemainingCents: { increment: lot.remainingCents } } });
    await tx.entityReferral.update({ where: { id: referral.id }, data: { rewardStatus: 'GRANTED', rewardDecidedAt: now, rewardPeriod: period, rewardLotId: lot.id } });
    await tx.auditLog.create({
      data: { actorType: 'SYSTEM', organizationId: referrerId, action: 'referral.exemption_granted', targetType: 'EntityReferral', targetId: String(referral.id), metadataJson: { lotId: lot.id, cents: lot.grantedCents, period, expiresAt: expiresAt.toISOString() } }
    });
    if (referrer.archivedAt === null) {
      await notifySigners(tx, referrerId, 'referral.exemptionGranted', String(referral.id), { referredName: referred.name, cents: lot.grantedCents, lastDay: lastValidDayOf(expiresAt) });
    }
    return { outcome: 'GRANTED', referralId: referral.id, lotId: lot.id, cents: lot.grantedCents } as const;
  }, QUEUED_TRANSACTION);
}

/**
 * Tras publicar (fuera de su transacción): si falla, la publicación ya está hecha y no se deshace; queda en el registro de errores y el barrido diario lo reintenta.
 */
export async function grantReferralExemptionSafely(db: Db, referredOrganizationId: string, now: Date = new Date()): Promise<void> {
  try {
    await grantReferralExemption(db, referredOrganizationId, now);
  } catch (error) {
    reportError(error, { stage: 'referral-exemption', referredOrganizationId });
  }
}

/**
 * Barrido diario (tarea `QUOTA_RENEWAL`): las recomendaciones sin decidir cuya entidad recomendada ya ha publicado, todas, por páginas de `batch` siguiendo el
 * identificador (una que falla o que espera al curso nuevo no tapa a las siguientes). Cada una en su transacción; un fallo no para las demás y queda en el registro
 * de errores. Con `deadline` (la de la tarea) deja de pedir páginas cuando se acerca: lo que quede lo decide la pasada siguiente.
 */
/** Margen antes del límite de la tarea para dejar de pedir páginas. */
const SWEEP_DEADLINE_MARGIN_MS = 15_000;

export async function sweepReferralExemptions(db: Db, now: Date = new Date(), batchSize = 200, deadline?: number): Promise<{ decided: number; failed: number }> {
  const batch = Math.max(1, Math.floor(batchSize));
  let decided = 0;
  let failed = 0;
  let afterId = 0;
  for (;;) {
    const due = await db.entityReferral.findMany({
      where: { id: { gt: afterId }, rewardStatus: null, referred: { initiatives: { some: PUBLISHED_INITIATIVE_WHERE } } },
      orderBy: { id: 'asc' },
      take: batch,
      select: { id: true, referredOrganizationId: true }
    });
    for (const row of due) {
      afterId = row.id;
      try {
        const result = await grantReferralExemption(db, row.referredOrganizationId, now);
        if (result.outcome === 'GRANTED' || result.outcome === 'NOT_GRANTED') decided += 1;
      } catch (error) {
        failed += 1;
        reportError(error, { stage: 'referral-exemption-sweep', referralId: row.id });
      }
    }
    if (due.length < batch || (deadline !== undefined && Date.now() >= deadline - SWEEP_DEADLINE_MARGIN_MS)) return { decided, failed };
  }
}
