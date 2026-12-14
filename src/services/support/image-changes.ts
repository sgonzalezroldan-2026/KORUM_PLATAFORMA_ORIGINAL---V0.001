import type { Db } from '@/lib/db';

/** Lo que cambia o quita una imagen publicada de una entidad (Sprint 5.24b, N153). Lo que haga KORUM desde la consola también cuenta. */
export const IMAGE_CHANGE_ACTIONS = [
  'initiative.cover_published',
  'initiative.cover_removed',
  'achievement.photo_published',
  'achievement.photo_removed',
  'sponsor.logo_published',
  'organization.image_published',
  'organization.image_removed',
  'organization.image_removed_by_korum'
] as const;

/** `true` si desde `since` se ha cambiado o borrado alguna imagen de la entidad. La petición no dice cuál: basta con cualquiera. */
export async function imagesChangedSince(db: Db, organizationId: string, since: Date): Promise<boolean> {
  return (await db.auditLog.findFirst({ where: { organizationId, action: { in: [...IMAGE_CHANGE_ACTIONS] }, occurredAt: { gte: since } }, select: { id: true } })) !== null;
}
