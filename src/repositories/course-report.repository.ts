import { academicYearFor, ACADEMIC_YEAR_START } from '@/core/finance/academic-year';
import type { KorumPrismaClient } from '@/lib/prisma';
import { PUBLIC_INITIATIVE_WHERE } from './entity-standing';
import { listThankedSponsors } from './sponsorship.repository';
import { authorizeTenant, type SessionActor } from './tenant-guard';

/**
 * Lo que la memoria del curso enseña de una entidad (Sprint 5.25c, R-24). Solo lectura para sus firmantes (y el Super-Admin, con registro). Todo lo que sale es
 * de la entidad en conjunto: lo conseguido, cuántas aportaciones, las ideas del buzón que llegaron a campaña (solo su título), los comercios amigos que hoy se ven
 * en público (solo el nombre) y el equipo que firma. **Nunca** importes por curso o grupo, ni nombres de familias, ni importes de comercios.
 */

const PUBLIC_FILE = { select: { id: true, visibility: true, deletedAt: true, bucket: true, objectKey: true } } as const;

/** Tope de logros que se leen: la memoria de una hoja no enseña más y lo demás se cuenta como «y N más». */
const ACHIEVEMENTS_READ = 200;

export interface ReportPhoto {
  id: string;
  bucket: string;
  objectKey: string;
}

export interface CourseAchievement {
  id: number;
  title: string;
  translationsJson: unknown;
  raisedCents: number;
  contributions: number;
  /** Liquidada: solo entonces salen sus fotos. */
  settled: boolean;
  before: ReportPhoto | null;
  after: ReportPhoto | null;
}

export interface CourseReportData {
  entity: { name: string; slug: string; contentLocale: string };
  course: string;
  /** Cursos con algo conseguido, más el vigente; el más reciente primero. */
  courses: string[];
  achievements: CourseAchievement[];
  totals: { achievements: number; contributions: number; raisedCents: number };
  ideas: string[];
  sponsors: { advertising: string[]; thanked: Array<{ id: number; name: string; cifHmac: string | null; paidAt: Date | null }>; hidden: Array<{ name: string; cifHmac: string | null }> };
  signers: Array<{ name: string; roleLabel: string | null; role: 'DIRECTOR' | 'COSIGNER' }>;
}

/** El momento en que empieza el curso siguiente al que se enseña: lo que llegó después no es de ese curso. */
function courseEnd(course: string): Date {
  const endYear = Number(course.slice(5, 9));
  return new Date(Date.UTC(endYear, ACADEMIC_YEAR_START.month - 1, ACADEMIC_YEAR_START.day));
}

/** El momento en que empieza el curso que se enseña. */
function courseStart(course: string): Date {
  return new Date(Date.UTC(Number(course.slice(0, 4)), ACADEMIC_YEAR_START.month - 1, ACADEMIC_YEAR_START.day));
}

/**
 * ¿Fue ya amigo en ese curso un comercio que hoy se ve? Cada año es una fila nueva: cuenta si algún año suyo (el mismo NIF, o la cadena de renovaciones) estaba
 * pagado y vigente en el curso, aunque haya renovado después.
 */
function friendsInCourse(rows: Array<{ id: number; cifHmac: string | null; renewedFromId: number | null; paidAt: Date | null; expiresAt: Date }>, start: Date, end: Date) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const active = rows.filter((row) => row.paidAt !== null && row.paidAt < end && row.expiresAt > start);
  const ids = new Set(active.map((row) => row.id));
  const taxIds = new Set(active.flatMap((row) => (row.cifHmac ? [row.cifHmac] : [])));
  return (sponsor: { id: number; cifHmac: string | null }): boolean => {
    if (sponsor.cifHmac && taxIds.has(sponsor.cifHmac)) return true;
    for (let row = byId.get(sponsor.id); row; row = row.renewedFromId === null ? undefined : byId.get(row.renewedFromId)) if (ids.has(row.id)) return true;
    return false;
  };
}

const publicPhoto = (file: { id: string; visibility: string; deletedAt: Date | null; bucket: string; objectKey: string } | null): ReportPhoto | null =>
  file && file.visibility === 'PUBLIC' && file.deletedAt === null ? { id: file.id, bucket: file.bucket, objectKey: file.objectKey } : null;

export async function loadCourseReportData(db: KorumPrismaClient, actor: SessionActor, organizationId: string, requestedCourse: string | null, now: Date): Promise<CourseReportData> {
  await authorizeTenant(db, actor, organizationId, { roles: ['DIRECTOR', 'COSIGNER'], action: 'organization.course_report_view', targetType: 'Organization', targetId: organizationId });
  const entity = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, slug: true, contentLocale: true } });

  const rows = await db.initiative.findMany({
    where: { organizationId, status: { in: ['GOAL_REACHED', 'CLOSED'] }, ...PUBLIC_INITIATIVE_WHERE },
    select: { id: true, status: true, title: true, translationsJson: true, raisedCents: true, totalContributions: true, closesAt: true, consolidatedAt: true, beforeFile: PUBLIC_FILE, afterFile: PUBLIC_FILE },
    orderBy: [{ closesAt: 'desc' }, { id: 'desc' }]
  });
  // Cada logro cuenta en el curso en que se consiguió (cuando se cerró con su meta o, en un evento, en su fecha).
  const dated = rows.map((row) => ({ row, course: academicYearFor(row.consolidatedAt ?? row.closesAt) }));
  const current = academicYearFor(now);
  const courses = [...new Set([current, ...dated.map((entry) => entry.course)])].sort().reverse();
  // Sin elegir: el curso vigente si ya tiene algo; si no, el último que tenga (la asamblea de principios de curso presenta el anterior).
  const withContent = courses.find((course) => dated.some((entry) => entry.course === course));
  const course = requestedCourse && courses.includes(requestedCourse) ? requestedCourse : (withContent ?? current);

  const inCourse = dated.filter((entry) => entry.course === course).map((entry) => entry.row);
  const achievements = inCourse.slice(0, ACHIEVEMENTS_READ).map((row) => ({
    id: row.id,
    title: row.title,
    translationsJson: row.translationsJson,
    raisedCents: row.raisedCents,
    contributions: row.totalContributions,
    settled: row.status === 'CLOSED',
    // Como en la página pública de logros: las fotos solo cuando la campaña está cerrada (liquidada).
    before: row.status === 'CLOSED' ? publicPhoto(row.beforeFile) : null,
    after: row.status === 'CLOSED' ? publicPhoto(row.afterFile) : null
  }));

  const end = courseEnd(course);
  const [ideaRows, visible, thanked, members, friendRows] = await Promise.all([
    db.initiative.findMany({
      // Ideas que llegaron a publicarse como campaña en ese curso (un borrador no cuenta).
      where: { organizationId, sourceIdeaId: { not: null }, status: { not: 'BUDGETING' }, quotaReservedAt: { not: null }, ...PUBLIC_INITIATIVE_WHERE },
      select: { quotaReservedAt: true, sourceIdea: { select: { title: true } } },
      orderBy: [{ quotaReservedAt: 'asc' }, { id: 'asc' }]
    }),
    db.sponsor.findMany({
      // El mismo criterio que la página pública de comercios amigos (modo publicidad, admitidos y vigentes).
      where: { organizationId, status: { in: ['APPROVED', 'CREDIT_POOL'] }, mode: 'ADVERTISING', amplifiesId: null, duplicateHeldUntil: null, expiresAt: { gt: now } },
      select: { id: true, name: true, cifHmac: true },
      orderBy: [{ tierRank: 'desc' }, { name: 'asc' }]
    }),
    listThankedSponsors(db, entity.slug, now),
    db.organizationMember.findMany({
      where: { organizationId, role: { in: ['DIRECTOR', 'COSIGNER'] } },
      select: { role: true, roleLabel: true, user: { select: { name: true } } },
      orderBy: [{ role: 'asc' }, { id: 'asc' }]
    }),
    // Todos sus años de comercio, también los vencidos: una renovación es una fila nueva, y quien renovó después de ese curso ya era amigo en él.
    db.sponsor.findMany({
      where: { organizationId, status: { in: ['APPROVED', 'CREDIT_POOL'] }, amplifiesId: null, duplicateHeldUntil: null, paidAt: { not: null } },
      select: { id: true, cifHmac: true, renewedFromId: true, paidAt: true, expiresAt: true }
    })
  ]);
  const wasFriend = friendsInCourse(friendRows, courseStart(course), end);

  return {
    entity,
    course,
    courses,
    achievements,
    totals: {
      achievements: inCourse.length,
      contributions: inCourse.reduce((sum, row) => sum + row.totalContributions, 0),
      raisedCents: inCourse.reduce((sum, row) => sum + row.raisedCents, 0)
    },
    ideas: ideaRows.filter((row) => academicYearFor(row.quotaReservedAt!) === course).map((row) => row.sourceIdea!.title),
    sponsors: {
      advertising: [...new Set(visible.filter(wasFriend).map((sponsor) => sponsor.name.trim()).filter(Boolean))],
      thanked: thanked.rows.filter(wasFriend),
      hidden: thanked.hidden
    },
    signers: members.map((member) => ({ name: member.user.name, roleLabel: member.roleLabel, role: member.role as 'DIRECTOR' | 'COSIGNER' }))
  };
}
