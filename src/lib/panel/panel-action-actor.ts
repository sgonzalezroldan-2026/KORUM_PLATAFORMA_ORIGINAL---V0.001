import { getSessionActor } from '@/lib/auth/session';
import type { KorumPrismaClient } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { describeActor, recordAudit, type SessionActor } from '@/repositories/tenant-guard';

/**
 * Quién actúa en una acción del panel (N66, Sprint 5.22a). Las acciones no pasan por el `layout`, así que vuelven a exigir aquí el segundo factor de la sesión
 * (auditoría del 3.2, M1): sin él no hay operación, como antes, pero ahora el rechazo queda en la auditoría (`tenant.access_denied`, motivo
 * `SECOND_FACTOR_REQUIRED`, con la operación intentada), como pide la Regla 01 §4. `recordAudit` aplica el tope de lo que la entidad ve en su registro.
 *
 * Devuelve `null` si la entidad no existe (no se anota: no hay entidad a la que atribuirlo) o si la sesión no puede actuar. El servicio sigue comprobando
 * el cargo y que el objetivo sea de esa entidad.
 */

export type PanelUserActor = Extract<SessionActor, { kind: 'user' }>;

export interface PanelActionContext {
  organizationId: string;
  actor: PanelUserActor;
}

/** El rechazo por falta de segundo factor, anotado. Separado para poder probarlo sin la sesión de Next. */
export async function panelActorOrDeny(db: Pick<KorumPrismaClient, 'auditLog'>, actor: SessionActor, organizationId: string, attempted: string): Promise<PanelUserActor | null> {
  if (actor.kind === 'user' && actor.secondFactor === true) return actor;
  await recordAudit(db, actor, {
    action: 'tenant.access_denied',
    organizationId,
    targetType: 'Organization',
    targetId: organizationId,
    metadata: { attempted, reason: 'SECOND_FACTOR_REQUIRED', ...describeActor(actor) }
  });
  return null;
}

/** La entidad de `orgSlug` y la persona de la sesión, con el segundo factor superado; `null` si no puede actuar (y el rechazo queda anotado). */
export async function panelActionContext(db: KorumPrismaClient, orgSlug: unknown, attempted: string): Promise<PanelActionContext | null> {
  if (typeof orgSlug !== 'string') return null;
  const organizationId = await findOrganizationIdBySlug(db, orgSlug.slice(0, 64));
  if (!organizationId) return null;
  const actor = await panelActorOrDeny(db, await getSessionActor(), organizationId, attempted);
  return actor ? { organizationId, actor } : null;
}
