/**
 * Hitos de la comunidad y sellos del curso (Sprint 5.27b, decisión 269). Reglas puras: de los hechos de una entidad en un curso escolar sale la lista cerrada de sellos que
 * ya ha ganado, cada uno con la fecha en que lo consiguió, y el último de ellos. **Nada se guarda**: se calcula cada vez con lo que ya existe, así que un sello puede
 * desaparecer si una devolución o un contracargo baja la cuenta (decisión tomada en el sprint, sin estado que corregir).
 *
 * Reglas del reparto:
 * - Todos los hitos son **de grupo y nunca de dinero**: ninguno se consigue con euros ni habla de importes, y no se compara una entidad con otra.
 * - Una entidad normal gana sellos por mejoras (campañas con presupuesto conseguidas), aportaciones del curso, el primer Antes y Después, un reto de grupo desbloqueado
 *   (sin decir cuál) y comercios amigos. Un colegio con ánimo de lucro, que no publica campañas ni recibe donaciones, gana por eventos celebrados y comercios.
 * - Cada curso escolar empieza su hoja (`academicYearFor`: el 22 de agosto).
 */

/** Las escaleras de números: cada una da un sello al llegar a cada uno de sus escalones. */
export const MILESTONE_LADDERS = {
  improvements: [1, 3, 5, 10],
  contributions: [50, 100, 250, 500, 1000],
  events: [1, 3, 5, 10],
  merchants: [5, 10]
} as const;

export type MilestoneLadder = keyof typeof MILESTONE_LADDERS;

const LADDER_KEY_PREFIX = { improvements: 'IMPROVEMENTS', contributions: 'CONTRIBUTIONS', events: 'EVENTS', merchants: 'MERCHANTS' } as const satisfies Record<MilestoneLadder, string>;

export type MilestoneKey =
  | `IMPROVEMENTS_${(typeof MILESTONE_LADDERS.improvements)[number]}`
  | `CONTRIBUTIONS_${(typeof MILESTONE_LADDERS.contributions)[number]}`
  | `EVENTS_${(typeof MILESTONE_LADDERS.events)[number]}`
  | `MERCHANTS_${(typeof MILESTONE_LADDERS.merchants)[number]}`
  | 'BEFORE_AFTER'
  | 'GROUP_CHALLENGE';

/** Todos los sellos que existen, en el orden en que se enseñan cuando coinciden en fecha. Lo vigilan las pruebas contra los catálogos de traducción. */
export const MILESTONE_KEYS: readonly MilestoneKey[] = [
  'IMPROVEMENTS_1',
  'BEFORE_AFTER',
  'IMPROVEMENTS_3',
  'IMPROVEMENTS_5',
  'IMPROVEMENTS_10',
  'EVENTS_1',
  'EVENTS_3',
  'EVENTS_5',
  'EVENTS_10',
  'CONTRIBUTIONS_50',
  'CONTRIBUTIONS_100',
  'CONTRIBUTIONS_250',
  'CONTRIBUTIONS_500',
  'CONTRIBUTIONS_1000',
  'GROUP_CHALLENGE',
  'MERCHANTS_5',
  'MERCHANTS_10'
];

export const ladderKey = (ladder: MilestoneLadder, step: number): MilestoneKey => `${LADDER_KEY_PREFIX[ladder]}_${step}` as MilestoneKey;

/** Qué escaleras cuentan para esta entidad. */
export function laddersFor(forProfitSchool: boolean): readonly MilestoneLadder[] {
  return forProfitSchool ? ['events', 'merchants'] : ['improvements', 'contributions', 'merchants'];
}

/** Los escalones de una escalera que ya se han alcanzado con `count`. */
export function reachedSteps(ladder: MilestoneLadder, count: number): number[] {
  return MILESTONE_LADDERS[ladder].filter((step) => count >= step);
}

export interface MilestoneFacts {
  course: string;
  forProfitSchool: boolean;
  /** Cuántos hay de cada cosa en el curso. Las que no cuentan para esta entidad van a 0. */
  counts: Record<MilestoneLadder, number>;
  /** El momento en que se llegó a cada escalón alcanzado (`null` si no se puede saber). */
  stepDates: Partial<Record<MilestoneLadder, Record<number, Date | null>>>;
  /** El primer Antes y Después publicado del curso: `null` si no hay ninguno y `at: null` si hay uno sin fecha. */
  beforeAfter: { at: Date | null } | null;
  /** Grupos que ya desbloquearon su premio en el curso (sin decir cuáles) y cuándo el primero; `null` si ninguno o si los retos están apagados. */
  groupChallenge: { groups: number; at: Date | null } | null;
}

export interface MilestoneStamp {
  key: MilestoneKey;
  at: Date | null;
  /** Solo en `GROUP_CHALLENGE`: cuántos grupos lo han conseguido, sin decir cuáles. */
  groups?: number;
}

export interface CourseMilestones {
  course: string;
  forProfitSchool: boolean;
  /** En orden cronológico; los que no tienen fecha, al final. */
  stamps: MilestoneStamp[];
  /** El último sello conseguido (el que se enseña en grande). */
  latest: MilestoneStamp | null;
}

const orderOf = (key: MilestoneKey): number => MILESTONE_KEYS.indexOf(key);

/** Cronológico; a igual momento, el orden de la lista cerrada; los sin fecha, al final. */
function compareStamps(a: MilestoneStamp, b: MilestoneStamp): number {
  if (a.at && b.at) return a.at.getTime() - b.at.getTime() || orderOf(a.key) - orderOf(b.key);
  if (a.at) return -1;
  if (b.at) return 1;
  return orderOf(a.key) - orderOf(b.key);
}

export function buildCourseMilestones(facts: MilestoneFacts): CourseMilestones {
  const stamps: MilestoneStamp[] = [];
  for (const ladder of laddersFor(facts.forProfitSchool)) {
    for (const step of reachedSteps(ladder, facts.counts[ladder])) stamps.push({ key: ladderKey(ladder, step), at: facts.stepDates[ladder]?.[step] ?? null });
  }
  // Ni el Antes y Después ni el reto de grupo existen sin campañas con presupuesto: un colegio con ánimo de lucro no los tiene.
  if (!facts.forProfitSchool) {
    if (facts.beforeAfter) stamps.push({ key: 'BEFORE_AFTER', at: facts.beforeAfter.at });
    if (facts.groupChallenge && facts.groupChallenge.groups > 0) stamps.push({ key: 'GROUP_CHALLENGE', at: facts.groupChallenge.at, groups: facts.groupChallenge.groups });
  }
  stamps.sort(compareStamps);
  // El último es el más reciente con fecha; uno sin fecha solo lo es si ninguno la tiene.
  const latest = [...stamps].reverse().find((stamp) => stamp.at !== null) ?? stamps.at(-1) ?? null;
  return { course: facts.course, forProfitSchool: facts.forProfitSchool, stamps, latest };
}

/** Qué enseña el bloque de la portada: el último sello con la hoja entera, el aviso de «ya está en marcha», o nada. */
export type MilestonesBlock = { kind: 'STAMPS'; milestones: CourseMilestones } | { kind: 'FIRST_IN_PROGRESS'; forProfitSchool: boolean } | null;

/**
 * Sin ningún sello y con una iniciativa abierta, «La primera mejora del curso ya está en marcha» (animar, no reprochar); sin ningún sello y sin nada abierto, el bloque
 * no aparece (un bloque vacío en la portada reprocharía).
 */
export function milestonesBlock(milestones: CourseMilestones, hasOpenInitiative: boolean): MilestonesBlock {
  if (milestones.stamps.length > 0) return { kind: 'STAMPS', milestones };
  return hasOpenInitiative ? { kind: 'FIRST_IN_PROGRESS', forProfitSchool: milestones.forProfitSchool } : null;
}
