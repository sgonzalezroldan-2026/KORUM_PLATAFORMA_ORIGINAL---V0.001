'use server';

import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { revalidateAchievements, revalidatePortal } from '@/lib/portal/revalidate-portal';
import { getPrisma } from '@/lib/prisma';
import { removeImageByKorum } from '@/services/admin/entity-images.service';
import { getStorageProvider } from '@/services/storage/provider-factory';

/** Retirar una imagen pública de una entidad desde su ficha 360º (Sprint 5.24a, `L-008`). Pide el Super-Admin verificado; quien actúa sale de la sesión. */
export type RemoveImageActionResult = { status: 'DONE' | 'INVALID_INPUT' | 'NOT_FOUND' | 'REAUTH_REQUIRED' };

export async function removeImageByKorumAction(payload: unknown): Promise<RemoveImageActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('organization.image_remove_by_korum');
    const db = getPrisma();
    const outcome = await removeImageByKorum(db, getStorageProvider, actor, payload, new Date(), await currentRequestMeta());
    if (outcome.status !== 'DONE') return { status: outcome.status };
    revalidateAchievements(outcome.orgSlug);
    revalidatePortal(outcome.orgSlug);
    if (outcome.outboxIds.length > 0) dispatchOutboxSoon(db, outcome.outboxIds, 'outbox-after-image-removal');
    return { status: 'DONE' };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
}
