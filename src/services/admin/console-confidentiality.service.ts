import { accessReviewDue, CONSOLE_CONFIDENTIALITY_VERSION, nextAccessReviewAt } from '@/core/admin/console-confidentiality';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { coarseUserAgent, recordAudit, TenantAccessError, type RequestMeta, type SessionActor } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';

/**
 * Compromiso de confidencialidad y revisión semestral de accesos de la consola (decisión 94, `L-059`). Reglas en `src/core/admin/console-confidentiality.ts`.
 *
 * - Aceptar el compromiso lo hace la propia persona, con la sesión de Super-Admin y el segundo factor de esta sesión (los mismos requisitos que abrir la consola). Queda en
 *   su cuenta (versión y fecha) y en la auditoría.
 * - Dejar anotada la revisión pide el Super-Admin **verificado** (segundo factor de hace menos de 10 minutos), como el resto de cambios del equipo: queda en la auditoría con
 *   cuántas personas tenían acceso y cuántas no habían aceptado aún el compromiso, sin sus emails.
 */

const auditOf = (meta?: RequestMeta) => ({ ipHash: meta?.ipHash ?? null, userAgent: coarseUserAgent(meta?.userAgent) });

export async function acceptConsoleConfidentiality(db: Db, actor: SessionActor, meta?: RequestMeta, now: Date = new Date()): Promise<void> {
  if (actor.kind !== 'user' || !actor.isSuperadmin || actor.secondFactor !== true) {
    // Como cualquier otra puerta de la consola: el intento queda en la auditoría.
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId: null, targetType: 'Console', targetId: '*', metadata: { attempted: 'superadmin.confidentiality_accept', reason: 'SUPERADMIN_ONLY' } });
    throw new TenantAccessError('SUPERADMIN_ONLY');
  }
  await inTransaction(db, async (tx) => {
    // Solo una cuenta que sigue siendo Super-Admin (si le retiraron el acceso mientras leía, no acepta nada) y que aún no ha aceptado esta versión: repetirlo no hace nada.
    const { count } = await tx.user.updateMany({
      where: { id: actor.userId, isSuperadmin: true, gdprAnonymizedAt: null, OR: [{ consoleConfidentialityVersion: null }, { consoleConfidentialityVersion: { not: CONSOLE_CONFIDENTIALITY_VERSION } }] },
      data: { consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION, consoleConfidentialityAcceptedAt: now }
    });
    if (count === 0) return;
    await writeAudit(tx, { actorType: 'USER', actorUserId: actor.userId, ...auditOf(meta), action: 'superadmin.confidentiality_accepted', targetType: 'User', targetId: actor.userId, metadata: { version: CONSOLE_CONFIDENTIALITY_VERSION } });
  });
}

export interface AccessReviewView {
  lastReviewedAt: Date | null;
  nextReviewAt: Date | null;
  due: boolean;
}

/** Última revisión anotada y si ya toca otra. */
export async function loadAccessReview(db: Db, now: Date = new Date()): Promise<AccessReviewView> {
  const last = await db.auditLog.findFirst({ where: { action: 'superadmin.access_reviewed' }, orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }], select: { occurredAt: true } });
  const lastReviewedAt = last?.occurredAt ?? null;
  return { lastReviewedAt, nextReviewAt: nextAccessReviewAt(lastReviewedAt), due: accessReviewDue(lastReviewedAt, now) };
}

/** Anota que se ha revisado la lista de personas con acceso a la consola. */
export async function recordAccessReview(db: Db, actor: VerifiedSuperadminActor, meta?: RequestMeta, now: Date = new Date()): Promise<void> {
  assertVerifiedSuperadmin(actor, 'superadmin.access_review', now);
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'superadmin.access_review', now);
    const admins = await tx.user.findMany({ where: { isSuperadmin: true, gdprAnonymizedAt: null }, select: { consoleConfidentialityVersion: true } });
    const pendingConfidentiality = admins.filter((admin) => admin.consoleConfidentialityVersion !== CONSOLE_CONFIDENTIALITY_VERSION).length;
    await writeAudit(tx, { actorType: 'USER', actorUserId: actor.userId, ...auditOf(meta), action: 'superadmin.access_reviewed', targetType: 'Console', targetId: 'team', metadata: { admins: admins.length, pendingConfidentiality } });
  });
}
