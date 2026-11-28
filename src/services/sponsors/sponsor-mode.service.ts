import { notifySigners } from '@/core/jobs/notify';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { validateModeChange, type SponsorModeError } from '@/core/sponsors/sponsor-mode-rules';
import type { SponsorMode } from '@/core/sponsors/sponsorship-rules';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, recordAudit, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';

export type { SponsorModeError };

/**
 * Cambio del modo de los comercios de una entidad (Sprint 5.16a, decisión 23). Lo hace **una** persona firmante de esa entidad (`DIRECTOR` o `COSIGNER`)
 * con el segundo factor en esta sesión, sin el Super-Admin ni la doble firma: no mueve dinero y solo afecta a los pagos nuevos. Pasar a publicidad exige la
 * declaración de que la entidad puede facturar con IVA, que queda registrada (cuándo y quién) bajo su responsabilidad; volver a donación la borra. Todas las
 * personas firmantes reciben el aviso (la otra se entera y quien lo hizo tiene su constancia) y queda en la auditoría, que la entidad no puede borrar.
 *
 * Al volver a donación, los comercios en publicidad conservan su distintivo hasta su fecha, sin renovación ni ampliaciones (decisión del promotor del
 * 2026-11-27): eso lo deciden las consultas de renovación y de ampliación, que miran el modo de la entidad en cada momento.
 */
export async function changeSponsorMode(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<{ mode: SponsorMode }> {
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: 'sponsor.mode_change' } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'sponsor.mode_change', targetType: 'Organization', targetId: organizationId, allowSuperadmin: false });
  return inTransaction(db, async (tx) => {
    // La fila de la entidad ordena dos cambios simultáneos: el segundo ve el modo que dejó el primero.
    const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { sponsorMode: true } });
    const { mode } = validateModeChange(organization.sponsorMode, payload);
    await tx.organization.update({
      where: { id: organizationId },
      data: mode === 'ADVERTISING' ? { sponsorMode: mode, sponsorVatDeclaredAt: now, sponsorVatDeclaredById: actor.userId } : { sponsorMode: mode, sponsorVatDeclaredAt: null, sponsorVatDeclaredById: null }
    });
    await recordAudit(
      tx,
      actor,
      { action: 'sponsor.mode_changed', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { from: organization.sponsorMode, to: mode, vatInvoicingDeclared: mode === 'ADVERTISING' } },
      { required: true }
    );
    await notifySigners(tx, organizationId, 'sponsor.modeChanged', `mode:${now.toISOString()}`, { mode, changedAt: now.toISOString() });
    return { mode };
  });
}
