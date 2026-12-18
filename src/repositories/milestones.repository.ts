import { academicYearEnd, academicYearFor, academicYearStart } from '@/core/finance/academic-year';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { effectiveRewardEnabled } from '@/core/public/challenge-switch';
import { buildCourseMilestones, milestonesBlock, reachedSteps, type CourseMilestones, type MilestoneFacts, type MilestoneLadder, type MilestonesBlock } from '@/core/public/milestones';
import { merchantsInCourse } from '@/core/sponsors/merchant-tenure';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { PUBLIC_INITIATIVE_WHERE, PUBLIC_ORGANIZATION_WHERE } from './entity-standing';

/**
 * Lo que hace falta para calcular los hitos de la comunidad de una entidad en un curso (Sprint 5.27b, decisión 269): recuentos y, solo de los escalones ya alcanzados, la
 * fecha en que se llegó a ellos (`skip` + `take: 1`, sin traer las aportaciones). Todo sale de lo que ya existe; no se guarda nada. Lo usan la portada pública (curso
 * vigente, por `slug`) y la memoria del curso (curso elegido, tras `authorizeTenant`). **Una sola definición de cada cosa** para que las dos pantallas no se contradigan:
 * una «mejora» es una campaña con presupuesto conseguida, en el curso en que se consolidó (`consolidatedAt ?? closesAt`, como los logros de la memoria).
 */

const PUBLIC_STATUSES = ['FUNDRAISING', 'GOAL_REACHED', 'CLOSED'] as const;

/** Tope de grupos desbloqueados cuya fecha se busca (una consulta por grupo): la entidad más grande tiene unas decenas; el resto cuenta, pero no se fecha. */
const UNLOCK_DATES_READ = 60;

const PUBLIC_FILE = { select: { visibility: true, deletedAt: true } } as const;
const isPublicFile = (file: { visibility: string; deletedAt: Date | null } | null): boolean => file !== null && file.visibility === 'PUBLIC' && file.deletedAt === null;

export interface CourseMilestonesRead {
  milestones: CourseMilestones;
  /** ¿Tiene alguna iniciativa abierta a aportaciones? Decide el aviso de «ya está en marcha» de la portada. */
  hasOpenInitiative: boolean;
}

/** Los escalones alcanzados de una lista de momentos ordenada: el escalón `n` se alcanzó en el momento número `n`. */
function stepDatesFrom(ladder: MilestoneLadder, moments: readonly Date[]): Record<number, Date | null> {
  return Object.fromEntries(reachedSteps(ladder, moments.length).map((step) => [step, moments[step - 1] ?? null]));
}

/** `null` si los hitos están apagados en la entidad (los ajustes de la entidad: ni portada, ni memoria, ni contador). */
export async function readCourseMilestones(db: Db, organizationId: string, course: string): Promise<CourseMilestonesRead | null> {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { legalForm: true, challengesEnabled: true, milestonesEnabled: true, sponsorThanksEnabled: true } });
  if (!organization || !organization.milestonesEnabled) return null;
  const forProfitSchool = isForProfitSchool(organization.legalForm);
  const start = academicYearStart(course);
  const end = academicYearEnd(course);

  const [initiatives, open, sponsorRows] = await Promise.all([
    db.initiative.findMany({
      where: { organizationId, status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE },
      select: {
        id: true,
        status: true,
        format: true,
        ticketSubtype: true,
        closesAt: true,
        consolidatedAt: true,
        academicYear: true,
        rewardEnabled: true,
        targetFamiliesPerCourse: true,
        courses: { select: { groupName: true, familiesCount: true } },
        beforeFile: PUBLIC_FILE,
        afterFile: PUBLIC_FILE
      }
    }),
    // Solo lo que daría el primer sello: una campaña con presupuesto y, en un colegio con ánimo de lucro, un evento con entradas (no una venta de vales).
    db.initiative.count({ where: { organizationId, status: 'FUNDRAISING', ...PUBLIC_INITIATIVE_WHERE, ...(forProfitSchool ? { format: 'TICKETING' as const, ticketSubtype: 'EVENT' as const } : { format: 'BUDGET' as const }) } }),
    db.sponsor.findMany({
      where: { organizationId, status: { in: ['APPROVED', 'CREDIT_POOL'] }, amplifiesId: null, duplicateHeldUntil: null, paidAt: { not: null } },
      select: { id: true, cifHmac: true, renewedFromId: true, paidAt: true, expiresAt: true, mode: true, thanksHiddenAt: true }
    })
  ]);

  // Cada logro cuenta en el curso en que se consiguió; lo ordenado de más antiguo a más reciente da la fecha de cada escalón.
  const achieved = initiatives
    .filter((row) => (row.status === 'GOAL_REACHED' || row.status === 'CLOSED') && academicYearFor(row.consolidatedAt ?? row.closesAt) === course)
    .map((row) => ({ row, at: row.consolidatedAt ?? row.closesAt }))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.row.id - b.row.id);
  const improvements = achieved.filter(({ row }) => row.format === 'BUDGET');
  const events = achieved.filter(({ row }) => row.format === 'TICKETING' && row.ticketSubtype === 'EVENT');
  const beforeAfter = achieved.find(({ row }) => row.status === 'CLOSED' && isPublicFile(row.beforeFile) && isPublicFile(row.afterFile));

  // Los comercios que se ven en público: los de publicidad y, si la entidad los agradece, los que donan y no pidieron quitar su nombre.
  const hiddenTaxIds = new Set(sponsorRows.filter((row) => row.thanksHiddenAt !== null && row.cifHmac).map((row) => row.cifHmac));
  const shown = sponsorRows.filter((row) => row.mode === 'ADVERTISING' || (organization.sponsorThanksEnabled && row.thanksHiddenAt === null && !(row.cifHmac && hiddenTaxIds.has(row.cifHmac))));
  const merchants = merchantsInCourse(shown, start, end);

  // Aportaciones del curso: donaciones pagadas y no devueltas de iniciativas visibles. Las entradas y los vales no son aportaciones.
  const contributionWhere = { organizationId, type: 'DONATION' as const, status: 'COMPLETED' as const, createdAt: { gte: start, lt: end }, initiative: { status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE } };
  const contributionsCount = forProfitSchool ? 0 : await db.contribution.count({ where: contributionWhere });
  const contributionMoments = await Promise.all(
    (forProfitSchool ? [] : reachedSteps('contributions', contributionsCount)).map(async (step) => {
      const found = await db.contribution.findFirst({ where: contributionWhere, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: step - 1, select: { createdAt: true } });
      return [step, found?.createdAt ?? null] as const;
    })
  );

  // El reto de grupo: un grupo lo desbloquea al llegar a la meta de su campaña (la misma cuenta que la tarjeta del reto). No sale con los retos apagados.
  const unlocked = forProfitSchool || !organization.challengesEnabled
    ? []
    : initiatives
        .filter((row) => row.academicYear === course && effectiveRewardEnabled(row.rewardEnabled, organization.challengesEnabled) && row.targetFamiliesPerCourse > 0)
        .flatMap((row) => row.courses.filter((group) => group.familiesCount >= row.targetFamiliesPerCourse).map((group) => ({ initiativeId: row.id, groupName: group.groupName, target: row.targetFamiliesPerCourse })));
  const unlockMoments = (
    await Promise.all(
      unlocked.slice(0, UNLOCK_DATES_READ).map(async (group) => {
        const found = await db.contribution.findFirst({
          where: { initiativeId: group.initiativeId, groupName: group.groupName, status: 'COMPLETED' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          skip: group.target - 1,
          select: { createdAt: true }
        });
        return found?.createdAt ?? null;
      })
    )
  ).flatMap((moment) => (moment ? [moment] : []));
  unlockMoments.sort((a, b) => a.getTime() - b.getTime());

  const facts: MilestoneFacts = {
    course,
    forProfitSchool,
    counts: { improvements: improvements.length, contributions: contributionsCount, events: events.length, merchants: merchants.length },
    stepDates: {
      improvements: stepDatesFrom('improvements', improvements.map(({ at }) => at)),
      events: stepDatesFrom('events', events.map(({ at }) => at)),
      merchants: stepDatesFrom('merchants', merchants.map(({ joinedAt }) => joinedAt)),
      contributions: Object.fromEntries(contributionMoments)
    },
    beforeAfter: beforeAfter ? { at: beforeAfter.at } : null,
    groupChallenge: unlocked.length > 0 ? { groups: unlocked.length, at: unlockMoments[0] ?? null } : null
  };
  return { milestones: buildCourseMilestones(facts), hasOpenInitiative: open > 0 };
}

/**
 * El bloque de la portada pública de una entidad (curso vigente): solo para entidades visibles y con los hitos encendidos. `null` si no hay nada que enseñar. Sin sesión
 * y sin nada de la persona que mira: la portada se genera una vez y se regenera cada minuto.
 */
export async function loadPublicMilestonesBlock(db: KorumPrismaClient, slug: string, now: Date): Promise<MilestonesBlock> {
  const organization = await db.organization.findFirst({ where: { slug, ...PUBLIC_ORGANIZATION_WHERE }, select: { id: true } });
  if (!organization) return null;
  const read = await readCourseMilestones(db, organization.id, academicYearFor(now));
  return read ? milestonesBlock(read.milestones, read.hasOpenInitiative) : null;
}

/**
 * ¿Hay algo que compartir en la portada de esta entidad? Para el contador de «Compartir este logro»: no cuenta nada si la entidad no es visible, si apagó los hitos o si
 * todavía no tiene ningún sello. Devuelve el identificador de la entidad, que nunca sale al navegador.
 */
export async function findSharableMilestonesOrganization(db: KorumPrismaClient, organizationId: string, now: Date): Promise<boolean> {
  const read = await readCourseMilestones(db, organizationId, academicYearFor(now));
  return read !== null && read.milestones.stamps.length > 0;
}

/** La entidad visible y con los hitos encendidos de un `slug`, en una sola lectura barata (antes de frenar y de calcular nada). */
export async function findVisibleMilestonesOrganizationId(db: KorumPrismaClient, slug: string): Promise<string | null> {
  const organization = await db.organization.findFirst({ where: { slug, milestonesEnabled: true, ...PUBLIC_ORGANIZATION_WHERE }, select: { id: true } });
  return organization?.id ?? null;
}
