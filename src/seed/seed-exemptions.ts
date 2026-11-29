import { EXEMPTION_VALIDITY_MONTHS_DEFAULT, exemptionExpiresAt } from '../core/finance/exemption-rules';
import type { KorumPrismaClient } from '../lib/prisma';
import type { SeedClock } from './seed-clock';
import type { KorumSeedData } from './seed-types';

/** Días antes del «hoy» de la semilla en que empezó a contar la exención del curso: así le quedan unos dos meses y medio en cualquier carga. */
const SEED_EXEMPTION_AGE_DAYS = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Partes de la exención de las entidades de la semilla (Sprint 5.18a2, decisión 135): el exento del curso y la beca de su medalla, con lo que les queda tras sus
 * campañas y un plazo que empezó 15 días antes del «hoy» de la semilla (las fechas se calculan respecto a la carga, como el resto: Sprint 5.7). Las campañas del curso
 * que reservaron exento o beca apuntan a su parte, para que una cancelación lo devuelva. Idempotente: una entidad que ya tiene partes no se toca.
 */
export async function seedExemptionLots(db: KorumPrismaClient, seed: KorumSeedData, clock: SeedClock): Promise<void> {
  const startsAt = new Date(clock.now.getTime() - SEED_EXEMPTION_AGE_DAYS * DAY_MS);
  const expiresAt = exemptionExpiresAt(startsAt, EXEMPTION_VALIDITY_MONTHS_DEFAULT);
  for (const school of seed.schools) {
    if ((await db.exemptionLot.count({ where: { organizationId: school.id } })) > 0) continue;
    const org = await db.organization.findUniqueOrThrow({ where: { id: school.id }, select: { quotaPeriod: true, exemptLimitCents: true, exemptRemainingCents: true, medalGrantCourseCents: true, medalGrantAvailableCents: true } });
    const reservations = await db.initiative.findMany({
      where: { organizationId: school.id, quotaReservedAt: { not: null }, quotaReleasedAt: null, quotaReservedPeriod: org.quotaPeriod },
      select: { id: true, quotaReservedAt: true, quotaReservedExemptCents: true, quotaReservedMedalCents: true }
    });
    const parts = [
      { kind: 'DEFAULT' as const, granted: Math.max(org.exemptLimitCents, org.exemptRemainingCents), remaining: org.exemptRemainingCents, reserved: (row: (typeof reservations)[number]) => row.quotaReservedExemptCents },
      { kind: 'MEDAL' as const, granted: Math.max(org.medalGrantCourseCents, org.medalGrantAvailableCents), remaining: org.medalGrantAvailableCents, reserved: (row: (typeof reservations)[number]) => row.quotaReservedMedalCents }
    ];
    for (const part of parts) {
      if (part.granted <= 0) continue;
      const lot = await db.exemptionLot.create({
        data: { organizationId: school.id, kind: part.kind, source: 'COURSE_RENEWAL', period: org.quotaPeriod, grantedCents: part.granted, remainingCents: part.remaining, startsAt, expiresAt },
        select: { id: true }
      });
      const uses = reservations.filter((row) => part.reserved(row) > 0).map((row) => ({ lotId: lot.id, initiativeId: row.id, amountCents: part.reserved(row), createdAt: row.quotaReservedAt ?? startsAt }));
      if (uses.length > 0) await db.exemptionLotUse.createMany({ data: uses });
    }
  }
}
