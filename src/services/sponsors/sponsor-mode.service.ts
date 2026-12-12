import { entitySponsorshipAnchor } from '@/repositories/sponsorship.repository';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { z } from 'zod';
import { notifySigners } from '@/core/jobs/notify';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { SponsorModeError, validateModeChange } from '@/core/sponsors/sponsor-mode-rules';
import type { SponsorMode } from '@/core/sponsors/sponsorship-rules';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { requireOwnedResource } from '@/repositories/ownership';
import { authorizeTenant, recordAudit, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';

export { SponsorModeError };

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
    const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { sponsorMode: true, legalForm: true } });
    const { mode } = validateModeChange(organization.sponsorMode, payload, isForProfitSchool(organization.legalForm));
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

export const sponsorThanksSchema = z.object({ enabled: z.boolean() }).strict();
export const sponsorThanksHiddenSchema = z.object({ sponsorId: z.number().int().positive().max(2_147_483_647), hidden: z.boolean() }).strict();

/** Sin segundo factor no se cambia nada: queda en la auditoría como acceso denegado. */
async function requireSecondFactor(db: KorumPrismaClient, actor: SessionActor, organizationId: string, attempted: string): Promise<void> {
  if (actor.kind === 'user' && actor.secondFactor === true) return;
  await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted } });
  throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
}

/**
 * Agradecimiento con el nombre a los comercios que donan (Sprint 5.16b, decisión 23): lo activa o lo apaga **una** persona firmante de la entidad, sin el
 * Super-Admin ni la doble firma (no mueve dinero), con el segundo factor de su sesión y en la auditoría. Solo cambia lo que se ve en la página de comercios.
 * Apagarlo es retirar un texto público y se puede también con la entidad suspendida (condiciones para entidades §15.2: `sponsor.thanks_disable` es una
 * excepción); encenderlo, no. Primero se autoriza y después se valida: un intento de fuera queda en la auditoría aunque envíe basura (auditoría del 5.16b, H4).
 */
export async function setSponsorThanks(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown): Promise<{ enabled: boolean }> {
  await requireSecondFactor(db, actor, organizationId, 'sponsor.thanks_enable');
  const parsed = sponsorThanksSchema.safeParse(payload);
  const action = parsed.success && !parsed.data.enabled ? 'sponsor.thanks_disable' : 'sponsor.thanks_enable';
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action, targetType: 'Organization', targetId: organizationId, allowSuperadmin: false });
  if (!parsed.success) throw new SponsorModeError('INVALID_INPUT');
  const { enabled } = parsed.data;
  return inTransaction(db, async (tx) => {
    const before = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: new Date() }, select: { sponsorThanksEnabled: true } });
    if (before.sponsorThanksEnabled === enabled) throw new SponsorModeError('UNCHANGED');
    await tx.organization.update({ where: { id: organizationId }, data: { sponsorThanksEnabled: enabled } });
    await recordAudit(tx, actor, { action: 'sponsor.thanks_changed', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { enabled } }, { required: true });
    return { enabled };
  });
}

/**
 * Quitar (o volver a poner) el nombre de **un** comercio que dona de «Gracias a…» (Sprint 5.16b, auditoría de seguridad H3): porque lo pide el comercio o porque
 * el nombre no es adecuado. Vale para todas sus donaciones en la entidad (el mismo comercio por su NIF, decisión 110) y para las que haga después: lo filtra
 * `thankedSponsorNames`. Una persona firmante con segundo factor, sin el Super-Admin, con auditoría. Quitarlo se puede con la entidad suspendida; ponerlo, no.
 */
export async function setSponsorThanksHidden(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<{ hidden: boolean }> {
  await requireSecondFactor(db, actor, organizationId, 'sponsor.thanks_hide');
  const parsed = sponsorThanksHiddenSchema.safeParse(payload);
  const action = parsed.success && !parsed.data.hidden ? 'sponsor.thanks_show' : 'sponsor.thanks_hide';
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action, targetType: 'Sponsor', targetId: parsed.success ? parsed.data.sponsorId : organizationId, allowSuperadmin: false });
  if (!parsed.success) throw new SponsorModeError('INVALID_INPUT');
  const { sponsorId, hidden } = parsed.data;
  const owner = await db.sponsor.findUnique({ where: { id: sponsorId }, select: { organizationId: true, mode: true, cifHmac: true, thanksHiddenAt: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Sponsor', resourceId: sponsorId, resourceLabel: 'Comercio', ownerOrganizationId: owner?.organizationId ?? null });
  // Solo se agradece a quien dona: en publicidad el comercio tiene su distintivo, que se gestiona en la moderación.
  if (!owner || owner.mode !== 'DONATION') throw new SponsorModeError('INVALID_INPUT');
  if ((owner.thanksHiddenAt !== null) === hidden) throw new SponsorModeError('UNCHANGED');
  return inTransaction(db, async (tx) => {
    const same = owner.cifHmac ? { cifHmac: owner.cifHmac } : { id: sponsorId };
    await tx.sponsor.updateMany({ where: { organizationId, mode: 'DONATION', ...same }, data: { thanksHiddenAt: hidden ? now : null } });
    await recordAudit(tx, actor, { action: hidden ? 'sponsor.thanks_hidden' : 'sponsor.thanks_shown', organizationId, targetType: 'Sponsor', targetId: String(sponsorId), metadata: { sameBusiness: owner.cifHmac !== null } }, { required: true });
    return { hidden };
  });
}

export interface SponsorSettingsView {
  mode: SponsorMode;
  /** Cuándo se declaró que la entidad puede facturar con IVA (solo en publicidad). */
  vatDeclaredAt: string | null;
  thanksEnabled: boolean;
  /** Titular de la entidad, que es quien hace la declaración (`{titular}` de primeras capas §10). */
  holder: string;
  /** Colegio con ánimo de lucro (Sprint 5.22b, decisión 243): solo publicidad, sin volver a donación. */
  forProfitSchool: boolean;
  /** Si ya tiene un evento o una venta de vales en el que apoyar el cobro de «Patrocinar el colegio» (decisión 244). */
  hasSponsorAnchor: boolean;
}

/** Los ajustes de los comercios en el panel: para quienes firman y, en solo lectura, para el Super-Admin (con registro). También con la entidad suspendida. */
export async function loadSponsorSettings(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<SponsorSettingsView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'organization.settings_view', targetType: 'Organization', targetId: organizationId });
  const organization = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { sponsorMode: true, sponsorVatDeclaredAt: true, sponsorThanksEnabled: true, legalName: true, legalForm: true } });
  const forProfitSchool = isForProfitSchool(organization.legalForm);
  return {
    mode: organization.sponsorMode,
    vatDeclaredAt: organization.sponsorVatDeclaredAt?.toISOString() ?? null,
    thanksEnabled: organization.sponsorThanksEnabled,
    holder: organization.legalName,
    forProfitSchool,
    hasSponsorAnchor: forProfitSchool && (await entitySponsorshipAnchor(db, organizationId)) !== null
  };
}
