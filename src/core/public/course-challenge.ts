import { z } from 'zod';
import { OFFICIAL_CULTURAL_GROUPS, OFFICIAL_SCHOOL_13_COURSES, OFFICIAL_SPORTS_CLUB_GROUPS, type ParticipationGroupCluster } from '@/types/korum.types';

/**
 * Reto por curso, equipo o grupo, **solo en positivo** (Regla 03 §6): cuenta aportaciones con grupo (una por pago, decisión 267) y dice cuánto le falta a un grupo
 * para el reto; nunca quién no ha aportado, ni un ranking, ni importes por grupo. El orden es siempre el de la plantilla de la entidad (el orden
 * natural de los cursos), jamás por número de aportaciones: ordenar de menos a más o de más a menos sería una clasificación. La ficha enseña **un solo grupo
 * cada vez** (el que elige la persona, decisión 266). `familiesCount` es el nombre interno de la columna: cuenta aportaciones, no familias distintas.
 */

export interface CourseProgressRow {
  groupName: string;
  familiesCount: number;
}

export interface CourseChallengeLine {
  groupName: string;
  /** Identificador estable para el parámetro `?grupo=` de los enlaces compartidos. */
  slug: string;
  familiesCount: number;
  target: number;
  reached: boolean;
  /** Familias que faltan para el reto (0 si ya lo ha logrado). */
  missing: number;
  /** De 0 a 100, entero; solo 100 si lo ha logrado. */
  pct: number;
}

const clusterSchema = z.array(z.object({ group: z.string(), items: z.array(z.string()) }));

/** Plantilla oficial del vertical, la misma que carga el alta de la entidad. */
export function defaultGroupTemplate(vertical: string): ParticipationGroupCluster[] {
  if (vertical === 'SPORTS_CLUB') return OFFICIAL_SPORTS_CLUB_GROUPS;
  if (vertical === 'CULTURAL') return OFFICIAL_CULTURAL_GROUPS;
  return OFFICIAL_SCHOOL_13_COURSES;
}

/** Grupos de la entidad con sus bloques (Infantil, Primaria, ESO, Comunidad…): los suyos si los personalizó (y son válidos) o la plantilla. */
export function orderedGroupClusters(vertical: string, participationGroupsJson: unknown): ParticipationGroupCluster[] {
  const parsed = clusterSchema.safeParse(participationGroupsJson);
  const clusters = parsed.success && parsed.data.some((cluster) => cluster.items.length > 0) ? parsed.data : defaultGroupTemplate(vertical);
  return clusters.filter((cluster) => cluster.items.length > 0);
}

/** Nombres de los grupos en el orden de la entidad: los suyos si los personalizó (y son válidos) o los de la plantilla de su vertical. */
export function orderedGroupNames(vertical: string, participationGroupsJson: unknown): string[] {
  return orderedGroupClusters(vertical, participationGroupsJson).flatMap((cluster) => cluster.items);
}

/**
 * Identificador de un grupo para la URL: minúsculas, sin acentos ni signos y sin la palabra suelta «de»
 * (`3º de Primaria` → `3-primaria`, `Sénior / Primer Equipo` → `senior-primer-equipo`).
 */
export function groupSlug(groupName: string): string {
  return groupName
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^|-)de(?=-|$)/g, '$1')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 60);
}

/** El grupo cuyo identificador coincide con `slug` (`?grupo=`), o `null`: el texto de la URL nunca se dibuja, solo se compara. */
export function findGroupBySlug(rows: readonly CourseProgressRow[], slug: string | null | undefined): CourseProgressRow | null {
  if (!slug) return null;
  return rows.find((row) => groupSlug(row.groupName) === slug) ?? null;
}

/**
 * Las líneas del reto en el orden de la entidad. Por defecto solo las de los grupos que ya suman (lo que usan las tarjetas y los textos de después de pagar);
 * con `includeEmpty`, **todos** los grupos de la entidad aunque aún no tengan a nadie (el desplegable «Mira cómo va tu curso» del Sprint 5.27a). Un grupo que
 * la entidad renombró y que ya sumaba sigue al final, con su nombre antiguo, como dice `renameNote`.
 */
export function buildCourseChallenge(rows: readonly CourseProgressRow[], target: number, order: readonly string[], options: { includeEmpty?: boolean } = {}): CourseChallengeLine[] {
  const safeTarget = Number.isSafeInteger(target) && target > 0 ? target : 1;
  const position = new Map(order.map((name, index) => [name, index] as const));
  const known = new Set(rows.filter((row) => row.familiesCount > 0).map((row) => row.groupName));
  const empty = options.includeEmpty ? order.filter((name) => !known.has(name)).map((name) => ({ groupName: name, familiesCount: 0 })) : [];
  return [...rows.filter((row) => row.familiesCount > 0), ...empty]
    .map((row) => {
      const reached = row.familiesCount >= safeTarget;
      return {
        groupName: row.groupName,
        slug: groupSlug(row.groupName),
        familiesCount: row.familiesCount,
        target: safeTarget,
        reached,
        missing: reached ? 0 : safeTarget - row.familiesCount,
        pct: reached ? 100 : Math.min(99, Math.floor((row.familiesCount * 100) / safeTarget))
      };
    })
    .sort((a, b) => {
      const indexA = position.get(a.groupName) ?? Number.MAX_SAFE_INTEGER;
      const indexB = position.get(b.groupName) ?? Number.MAX_SAFE_INTEGER;
      return indexA !== indexB ? indexA - indexB : a.groupName.localeCompare(b.groupName, 'es');
    });
}

export interface ChallengeSummary {
  /** Aportaciones con grupo de toda la comunidad (una por pago): no es el «💛 X aportaciones» de la ficha, que cuenta todos los pagos. */
  total: number;
  /** Grupos que ya suman al menos una aportación. */
  groupsWithPoints: number;
  /** Grupos que ya desbloquearon su premio (sin decir cuáles, Sprint 5.27a, decisión 266). */
  reachedGroups: number;
}

/** La línea de toda la comunidad que la ficha enseña de entrada, sin cifras por grupo. */
export function summarizeChallenge(lines: readonly CourseChallengeLine[]): ChallengeSummary {
  return {
    total: lines.reduce((sum, line) => sum + line.familiesCount, 0),
    groupsWithPoints: lines.filter((line) => line.familiesCount > 0).length,
    reachedGroups: lines.filter((line) => line.reached).length
  };
}

/**
 * «Solo faltan…» se guarda para la recta final: cuando falta una cuarta parte del reto o menos. Con enteros (`missing × 4 ≤ target`), sin decimales; antes de eso
 * la ficha dice «Faltan N aportaciones para «premio»» (decisión 266). Solo la usa la tarjeta del reto de la ficha: la tarjeta de WhatsApp y el mensaje de
 * después de pagar siguen diciendo «¡Solo faltan…!».
 */
export function isFinalStretch(missing: number, target: number): boolean {
  return Number.isSafeInteger(missing) && Number.isSafeInteger(target) && missing > 0 && target > 0 && missing * 4 <= target;
}
