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
 *   (pasarela, límites y modo de los tramos, meses del exento, coste por devolución), y nada si no cambia nada de eso. Una entidad con coste de PAYCOMET propio
 *   (Sprint 5.20a2, decisión 172) no recibe el cambio de la pasarela global, que no le aplica; ni una con coste por devolución propio (Sprint 5.20c2b,
 *   decisiones 187 y 208) el del coste por devolución global.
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

const GATEWAY_NOTICE_KEYS: ReadonlySet<string> = new Set(['gatewayPctBps', 'gatewayFixedCents']);
const REFUND_FEE_NOTICE_KEY = 'refundFeeCents';

/** Cambio de las reglas globales. Devuelve cuántos emails se han puesto en la bandeja. */
export async function noticeGlobalTariffChange(tx: Db, changes: readonly TariffNoticeChange[], now: Date): Promise<number> {
  if (changes.length === 0) return 0;
  const effectiveAt = now.toISOString();
  const noticeId = `G${now.getTime()}`;
  await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { tariffsChangedAt: now } });
  const shared = globalOnlyChanges(changes);
  const withoutGateway = (list: readonly TariffNoticeChange[]) => list.filter((change) => !GATEWAY_NOTICE_KEYS.has(change.key));
  const withoutRefundFee = (list: readonly TariffNoticeChange[]) => list.filter((change) => change.key !== REFUND_FEE_NOTICE_KEY);
  // Ocho grupos: tarifa, pasarela y coste por devolución, cada uno global o propio. Cada entidad recibe solo lo que de verdad le cambia.
  const organizations = await tx.organization.findMany({ where: { archivedAt: null }, select: { id: true, customRules: true, gatewayPctBps: true, refundFeeCents: true } });
  const groups = new Map<string, { changes: TariffNoticeChange[]; ids: string[] }>();
  for (const organization of organizations) {
    const ownGateway = organization.gatewayPctBps !== null;
    const ownRefundFee = organization.refundFeeCents !== null;
    const base = organization.customRules ? shared : [...changes];
    const gatewayApplied = ownGateway ? withoutGateway(base) : base;
    const list = ownRefundFee ? withoutRefundFee(gatewayApplied) : gatewayApplied;
    if (list.length === 0) continue;
    const key = `${organization.customRules ? 'C' : 'E'}${ownGateway ? 'G' : 'g'}${ownRefundFee ? 'R' : 'r'}`;
    const group = groups.get(key) ?? { changes: list, ids: [] };
    group.ids.push(organization.id);
    groups.set(key, group);
  }
  let queued = 0;
  for (const group of groups.values()) {
    await tx.organization.updateMany({ where: { id: { in: group.ids } }, data: { tariffsChangedAt: now } });
    queued += await queueNotice(tx, group.ids, { scope: 'GLOBAL', effectiveAt, changes: group.changes }, noticeId);
  }
  return queued;
}

/** Cambio de las tarifas propias de una entidad desde su ficha 360º. */
export async function noticeEntityTariffChange(tx: Db, organizationId: string, changes: readonly TariffNoticeChange[], now: Date): Promise<number> {
  if (changes.length === 0) return 0;
  await tx.organization.update({ where: { id: organizationId }, data: { tariffsChangedAt: now } });
  return queueNotice(tx, [organizationId], { scope: 'ENTITY', effectiveAt: now.toISOString(), changes: [...changes] }, `E${now.getTime()}`);
}
