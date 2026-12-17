import { readReminderLink } from '@/core/entity/reminder-link';
import { inTransaction, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { writeAudit } from '@/services/audit/audit.service';

/**
 * Recibir o no los recordatorios de KORUM a las entidades (Sprint 5.25d; LSSI art. 21.2). Es de la **persona**, no de la entidad: vale desde sus Ajustes (con su
 * sesión) y desde el enlace firmado de cada recordatorio, sin entrar. Los avisos del servicio (firmas, dinero, plazos) no se ven afectados. Cada cambio queda en
 * la auditoría como algo de la cuenta, que las entidades no ven.
 */

async function apply(db: Db, userId: string, enabled: boolean, via: 'SETTINGS' | 'EMAIL_LINK' | 'SIGNUP', now: Date): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    const { count } = await tx.user.updateMany({
      where: { id: userId, gdprAnonymizedAt: null, entityRemindersOffAt: enabled ? { not: null } : null },
      data: { entityRemindersOffAt: enabled ? null : now }
    });
    if (count === 0) return false;
    await writeAudit(tx, { actorType: 'USER', actorUserId: userId, action: enabled ? 'account.reminders_on' : 'account.reminders_off', targetType: 'User', targetId: userId, metadata: { via } });
    return true;
  });
}

/** Desde Ajustes: la persona de la sesión. Quien llama ya ha comprobado que es ella. */
export const setEntityReminders = (db: KorumPrismaClient, userId: string, enabled: boolean, now: Date = new Date()): Promise<boolean> => apply(db, userId, enabled, 'SETTINGS', now);

/** La casilla «No quiero recibir recordatorios» del alta y de la invitación de firmante (LSSI art. 21.2: también al recoger los datos). */
export const declineEntityReminders = (db: Db, userId: string, now: Date = new Date()): Promise<boolean> => apply(db, userId, false, 'SIGNUP', now);

export const loadEntityRemindersEnabled = async (db: KorumPrismaClient, userId: string): Promise<boolean> =>
  (await db.user.findUnique({ where: { id: userId }, select: { entityRemindersOffAt: true } }))?.entityRemindersOffAt === null;

export type OptOutView = 'INVALID' | 'OPEN' | 'DONE';

/** Lo que enseña la página del enlace: nada de la persona, solo si el enlace vale y si ya está de baja. */
export async function loadReminderOptOutView(db: KorumPrismaClient, secret: string, token: string): Promise<OptOutView> {
  const userId = readReminderLink(secret, token);
  if (!userId) return 'INVALID';
  const user = await db.user.findUnique({ where: { id: userId }, select: { entityRemindersOffAt: true, gdprAnonymizedAt: true } });
  if (!user || user.gdprAnonymizedAt) return 'INVALID';
  return user.entityRemindersOffAt ? 'DONE' : 'OPEN';
}

/** La baja desde el enlace: idempotente. `false` si el enlace no vale. */
export async function optOutFromReminderLink(db: KorumPrismaClient, secret: string, token: string, now: Date = new Date()): Promise<boolean> {
  const view = await loadReminderOptOutView(db, secret, token);
  if (view === 'INVALID') return false;
  if (view === 'OPEN') await apply(db, readReminderLink(secret, token)!, false, 'EMAIL_LINK', now);
  return true;
}
