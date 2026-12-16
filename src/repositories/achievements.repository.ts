import type { KorumPrismaClient } from '@/lib/prisma';
import { PUBLIC_INITIATIVE_WHERE, PUBLIC_ORGANIZATION_WHERE } from './entity-standing';
import { authorizeTenant, type SessionActor } from './tenant-guard';

/**
 * Logros conseguidos de una entidad (Entorno 1, Sprint 3.6): iniciativas `GOAL_REACHED` y `CLOSED` con su agradecimiento y, si la entidad las ha
 * subido, las fotos Antes / Después. Solo campos públicos; una foto solo cuenta si su fichero es público y no está borrado.
 *
 * Desde el Sprint 4.4a (heredado del 3.6) las fotos de una iniciativa solo se enseñan cuando está `CLOSED`: su liquidación ya tiene las dos firmas y se ha
 * enviado. Hasta entonces la entidad puede subirlas y cambiarlas, pero las familias no las ven (ni por la lista ni por la ruta del fichero).
 */

const PUBLIC_FILE = { select: { id: true, visibility: true, deletedAt: true } } as const;

/** Tope de logros en pantalla (los más recientes primero). */
export const PUBLIC_ACHIEVEMENTS_LIMIT = 48;

/** Las iniciativas que la página de logros enseña (las mismas que cuenta `hasPublicAchievements`). */
const achievementsWhere = (slug: string) => ({ status: { in: ['GOAL_REACHED' as const, 'CLOSED' as const] }, ...PUBLIC_INITIATIVE_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE } });

/** ¿Tiene la entidad algún logro que enseñar? Decide si el portal muestra la pestaña «Logros» (Sprint 5.25a, R-09). */
export async function hasPublicAchievements(db: KorumPrismaClient, slug: string): Promise<boolean> {
  return (await db.initiative.findFirst({ where: achievementsWhere(slug), select: { id: true } })) !== null;
}

const ACHIEVEMENT_SELECT = {
  id: true,
  status: true,
  title: true,
  description: true,
  thanksMessage: true,
  raisedCents: true,
  totalContributions: true,
  format: true,
  closesAt: true,
  updatedAt: true,
  translationsJson: true,
  beforeFile: PUBLIC_FILE,
  afterFile: PUBLIC_FILE
} as const;

type PublicFileRow = { id: string; visibility: string; deletedAt: Date | null } | null;

const publicId = (file: PublicFileRow) => (file && file.visibility === 'PUBLIC' && file.deletedAt === null ? file.id : null);

/** Las fotos solo salen con la iniciativa cerrada (ver arriba). */
const toAchievement = <T extends { status: string; beforeFile: PublicFileRow; afterFile: PublicFileRow }>({ beforeFile, afterFile, status, ...row }: T) => ({
  ...row,
  beforeFileId: status === 'CLOSED' ? publicId(beforeFile) : null,
  afterFileId: status === 'CLOSED' ? publicId(afterFile) : null
});

export async function listPublicAchievements(db: KorumPrismaClient, slug: string) {
  const rows = await db.initiative.findMany({ where: achievementsWhere(slug), select: ACHIEVEMENT_SELECT, orderBy: [{ closesAt: 'desc' }, { id: 'desc' }], take: PUBLIC_ACHIEVEMENTS_LIMIT });
  return rows.map(toAchievement);
}

/** Un logro de la entidad, para su página «Así lo consiguió» (Sprint 5.25c): `null` si no existe, no es público o es de otra entidad. */
export async function getPublicAchievement(db: KorumPrismaClient, slug: string, initiativeId: number) {
  const row = await db.initiative.findFirst({ where: { id: initiativeId, ...achievementsWhere(slug) }, select: ACHIEVEMENT_SELECT });
  return row ? toAchievement(row) : null;
}

/** Un fichero público de imagen, para servirlo por la ruta de desarrollo (`/api/files/public/[id]`). Nada más sale de aquí. */
export async function getPublicImageFile(db: KorumPrismaClient, fileId: string) {
  return db.fileAsset.findFirst({
    where: {
      id: fileId,
      visibility: 'PUBLIC',
      deletedAt: null,
      // Una foto Antes / Después solo sale si su iniciativa ya está cerrada (liquidación con doble firma hecha, Sprint 4.4a).
      OR: [
        { purpose: { in: ['ORG_LOGO', 'ORG_BANNER', 'SPONSOR_LOGO'] } },
        // La imagen de una campaña cancelada, vencida, en votación o devuelta ya no se sirve (Sprint 4.4c, auditoría de seguridad); la de un borrador sí, para
        // la vista previa del Estudio (su identificador no aparece en el portal).
        { purpose: 'INITIATIVE_COVER', initiativeCovers: { some: { status: { in: ['BUDGETING', 'FUNDRAISING', 'GOAL_REACHED', 'CLOSED'] } } } },
        { purpose: 'INITIATIVE_BEFORE', initiativeBefores: { some: { status: 'CLOSED' } } },
        { purpose: 'INITIATIVE_AFTER', initiativeAfters: { some: { status: 'CLOSED' } } }
      ]
    },
    select: { id: true, bucket: true, objectKey: true, mimeType: true, sha256: true }
  });
}

/**
 * Iniciativas de la entidad que ya pueden tener su logro (o lo van a tener), para que quien firma suba las fotos Antes / Después y escriba el
 * agradecimiento. Solo `DIRECTOR` y `COSIGNER` de esa entidad; la vista no lleva importes internos ni datos de personas.
 */
export async function listAchievementWorkbench(db: KorumPrismaClient, actor: SessionActor, organizationId: string) {
  await authorizeTenant(db, actor, organizationId, { roles: ['DIRECTOR', 'COSIGNER'], action: 'achievement.list', targetType: 'Initiative' });
  const rows = await db.initiative.findMany({
    // Una mejora se puede fotografiar mientras recauda (el «antes»); una taquilla, solo cuando ha terminado su venta (repaso del Sprint 5.6).
    where: { organizationId, OR: [{ status: { in: ['GOAL_REACHED', 'CLOSED'] } }, { status: 'FUNDRAISING', format: 'BUDGET' }] },
    select: { id: true, title: true, status: true, thanksMessage: true, beforeFileId: true, afterFileId: true },
    orderBy: [{ status: 'desc' }, { id: 'desc' }]
  });
  return rows;
}
