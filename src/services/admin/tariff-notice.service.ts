import type { Prisma } from '@/generated/prisma/client';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { globalOnlyChanges, type TariffNoticeChange } from '@/core/admin/tariff-notice';
import type { Db } from '@/lib/db';

/**
 * Cambio de tarifas en la consola (Sprint 5.18, decisión 87): fecha del cambio y email informativo (`tariff.changed`) a quienes firman en las entidades a las que
 * afecta. Lo publicado conserva lo que aceptó; el email lo dice. Se escribe en la transacción del guardado, con las filas ya bloqueadas: si el guardado se
 * deshace, no sale ningún email.
 *
 * - **Motor de reglas (`GLOBAL`):** las entidades sin tarifa propia reciben todo lo que cambia; las de tarifa propia, solo lo que se lee de las reglas globales
 *   (pasarela, límites y modo de los tramos, meses del exento), y nada si no cambia nada de eso.
 * - **Ficha 360º (`ENTITY`):** solo esa entidad.
 *
 * `noticeId` hace única la tanda: cada guardado avisa una vez a cada persona de cada entidad.
 */

const activeSigners = (organizationIds: readonly string[]): Prisma.OrganizationMemberWhereInput => ({ organizationId: { in: [...organizationIds] }, role: { in: [...SIGNER_ROLES] }, user: { gdprAnonymizedAt: null, isSuperadmin: false } });

async function queueNotice(tx: Db, organizationIds: readonly string[], payload: { scope: 'GLOBAL' | 'ENTITY'; effectiveAt: string; changes: TariffNoticeChange[] }, noticeId: string): Promise<number> {
  if (organizationIds.length === 0 || payload.changes.length === 0) return 0;
  const signers = await tx.organizationMember.findMany({ where: activeSigners(organizationIds), select: { organizationId: true, userId: true, user: { select: { email: true, locale: true } } } });
  if (signers.length === 0) return 0;
  const { count } = await tx.outboxMessage.createMany({
    data: signers.map((signer) => ({
      idempotencyKey: `tariff.changed:${noticeId}:${signer.organizationId}:${signer.userId}`,
      templateKey: 'tariff.changed',
      locale: signer.user.locale,
      toAddress: signer.user.email,
      userId: signer.userId,
      organizationId: signer.organizationId,
      payloadJson: payload as unknown as Prisma.InputJsonObject
    })),
    skipDuplicates: true
  });
  return count;
}

/** Cambio de las reglas globales. Devuelve cuántos emails se han puesto en la bandeja. */
export async function noticeGlobalTariffChange(tx: Db, changes: readonly TariffNoticeChange[], now: Date): Promise<number> {
  if (changes.length === 0) return 0;
  const effectiveAt = now.toISOString();
  const noticeId = `G${now.getTime()}`;
  await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { tariffsChangedAt: now } });
  const eligible = { customRules: false, archivedAt: null };
  const custom = { customRules: true, archivedAt: null };
  const shared = globalOnlyChanges(changes);
  await tx.organization.updateMany({ where: eligible, data: { tariffsChangedAt: now } });
  if (shared.length > 0) await tx.organization.updateMany({ where: custom, data: { tariffsChangedAt: now } });
  const [eligibleIds, customIds] = await Promise.all([
    tx.organization.findMany({ where: eligible, select: { id: true } }),
    shared.length > 0 ? tx.organization.findMany({ where: custom, select: { id: true } }) : Promise.resolve([])
  ]);
  const toEligible = await queueNotice(tx, eligibleIds.map((row) => row.id), { scope: 'GLOBAL', effectiveAt, changes: [...changes] }, noticeId);
  const toCustom = await queueNotice(tx, customIds.map((row) => row.id), { scope: 'GLOBAL', effectiveAt, changes: shared }, noticeId);
  return toEligible + toCustom;
}

/** Cambio de las tarifas propias de una entidad desde su ficha 360º. */
export async function noticeEntityTariffChange(tx: Db, organizationId: string, changes: readonly TariffNoticeChange[], now: Date): Promise<number> {
  if (changes.length === 0) return 0;
  await tx.organization.update({ where: { id: organizationId }, data: { tariffsChangedAt: now } });
  return queueNotice(tx, [organizationId], { scope: 'ENTITY', effectiveAt: now.toISOString(), changes: [...changes] }, `E${now.getTime()}`);
}
