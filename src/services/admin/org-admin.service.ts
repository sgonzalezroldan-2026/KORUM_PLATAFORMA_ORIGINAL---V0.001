import { invalidRuleFields } from '@/core/admin/global-rules';
import { defaultLotStates, moveLiveDefaultLot, trackUntrackedDefault } from '@/core/finance/exemption-lots';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { categoryRuleSchema, categorySchema, invalidTariffFields, pickTariffValues, shiftedExemptRemaining, tariffSchema } from '@/core/admin/org-360-rules';
import { inTransaction, isUniqueViolation, type Db } from '@/lib/db';
import { tariffNoticeChanges } from '@/core/admin/tariff-notice';
import { noticeEntityTariffChange } from './tariff-notice.service';
import { coarseUserAgent, type RequestMeta } from '@/repositories/tenant-guard';

/**
 * Acciones de la ficha 360º sobre una entidad (Sprint 5.2): sus tarifas propias y sus categorías. Quién firma por la entidad lo regula ella misma (decisión del promotor, 2026-11-12): el Super-Admin no da de baja ni confirma puestos.
 * Todas exigen el Super-Admin verificado (TOTP de hace menos de 10 minutos), bloquean primero la fila de la entidad (dos personas a la vez se ordenan)
 * y dejan en la auditoría el antes y el después, sin datos personales.
 */

export type OrgAdminRejection = 'NOT_FOUND' | 'ARCHIVED' | 'INVALID' | 'STALE' | 'LIMIT_BELOW_USED' | 'CATEGORY_EXISTS' | 'CATEGORY_NOT_FOUND';

export class OrgAdminRejectedError extends Error {
  constructor(
    readonly reason: OrgAdminRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede completar la operación sobre la entidad: ${reason}.`);
    this.name = 'OrgAdminRejectedError';
  }
}

/** Bloquea la fila de la entidad y la devuelve; una entidad archivada no se toca (su ficha es solo de lectura). */
export async function lockOrganization(tx: Db, organizationId: string, now: Date): Promise<void> {
  const { count } = await tx.organization.updateMany({ where: { id: organizationId, archivedAt: null }, data: { updatedAt: now } });
  if (count === 1) return;
  const exists = await tx.organization.findUnique({ where: { id: organizationId }, select: { archivedAt: true } });
  throw new OrgAdminRejectedError(exists ? 'ARCHIVED' : 'NOT_FOUND');
}

// Con quién y desde dónde (huella de la IP y navegador resumido), como el motor de reglas (`auditWho`).
const audit = (tx: Db, actor: VerifiedSuperadminActor, organizationId: string, action: string, targetType: string, targetId: string, metadata: Record<string, unknown>, meta?: RequestMeta) =>
  tx.auditLog.create({ data: { actorType: 'USER', actorUserId: actor.userId, ipHash: meta?.ipHash ?? null, userAgent: coarseUserAgent(meta?.userAgent), organizationId, action, targetType, targetId, metadataJson: metadata as never } });

/**
 * Tarifas propias de la entidad. Con `customRules` encendido se guardan sus once campos (enteros: céntimos y puntos básicos; Zod rechaza lo imposible);
 * apagado, la entidad vuelve a las globales y sus campos se igualan a ellas, porque el Estudio lee los de la entidad. Cambiar el límite exento mueve el
 * cupo restante lo mismo, de modo que lo ya gastado en el curso no cambia. **Solo afecta a campañas futuras**: las ya calculadas conservan su pizarra, y una taquilla o
 * venta de vales publicada, sus Gastos de gestión digital (Sprint 5.18, decisión 87: se pueden cambiar con ventas abiertas). Un cambio deja su fecha y avisa por
 * email a quienes firman en la entidad (`tariff.changed`).
 */
export async function saveOrganizationTariffs(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<void> {
  assertVerifiedSuperadmin(actor, 'organization.tariffs_update', now);
  const parsed = tariffSchema.safeParse(raw);
  if (!parsed.success) throw new OrgAdminRejectedError('INVALID', invalidTariffFields(parsed.error));
  const input = parsed.data;
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.tariffs_update', now);
    await lockOrganization(tx, organizationId, now);
    const [before, global] = await Promise.all([
      tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { customRules: true, quotaPeriod: true, exemptLimitCents: true, exemptRemainingCents: true, exemptCapPerCampaignCents: true, exemptCapPerCampaignBps: true, t1Bps: true, t2Bps: true, t3Bps: true, sponsorFeeBps: true, sponsorDonationFeeBps: true, fullIntegrityCheckCents: true, ticketFeeFixedCents: true, ticketFeeBps: true, voucherFeeFixedCents: true, voucherFeeBps: true, maintActive: true, maintPerInitCents: true, maintAnnualCapCents: true, exemptLimitNextCents: true, maintAnnualCapNextCents: true } }),
      tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } })
    ]);
    const values = pickTariffValues(input.customRules ? input : global);
    // Lo que ya caducó no se resucita (Sprint 5.18a2, decisión 135): con el exento del curso caducado solo cambia el límite.
    const lotState = (await defaultLotStates(tx, [{ id: organizationId, quotaPeriod: before.quotaPeriod }], now)).get(organizationId);
    const { exemptRemainingCents: remainingNow } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { exemptRemainingCents: true } });
    // Lo concedido se respeta durante su plazo (decisión 87, Sprint 5.18): bajar el importe sin comisión con el del curso aún vigente, o subir el tope anual del
    // mantenimiento, no cambia el curso en marcha; espera a la renovación (`exemptLimitNextCents`, `maintAnnualCapNextCents`). Lo que mejora vale al momento.
    const keepExempt = lotState !== 'EXPIRED' && values.exemptLimitCents < before.exemptLimitCents;
    const keepMaintCap = values.maintAnnualCapCents > before.maintAnnualCapCents;
    const exemptRemainingCents = keepExempt || lotState === 'EXPIRED' ? remainingNow : shiftedExemptRemaining(before.exemptLimitCents, values.exemptLimitCents, remainingNow);
    // Un límite propio por debajo de lo ya gastado se rechaza al editarlo. Al **volver a los globales** se acepta aunque el global sea menor que lo gastado (la
    // entidad ya no puede quedarse atrapada): el cupo restante queda a 0 y no se crea cupo nuevo.
    if (exemptRemainingCents === null && input.customRules) throw new OrgAdminRejectedError('LIMIT_BELOW_USED', ['exemptLimitCents']);
    const data = {
      ...values,
      exemptLimitCents: keepExempt ? before.exemptLimitCents : values.exemptLimitCents,
      exemptLimitNextCents: keepExempt ? values.exemptLimitCents : null,
      maintAnnualCapCents: keepMaintCap ? before.maintAnnualCapCents : values.maintAnnualCapCents,
      maintAnnualCapNextCents: keepMaintCap ? values.maintAnnualCapCents : null,
      customRules: input.customRules,
      exemptRemainingCents: exemptRemainingCents ?? 0
    };
    await tx.organization.update({ where: { id: organizationId }, data });
    if (keepExempt) {
      // La parte vigente del curso no se toca.
    } else if (lotState === 'LIVE') await moveLiveDefaultLot(tx, organizationId, before.quotaPeriod, data.exemptRemainingCents, now);
    else if (lotState === 'UNTRACKED') await trackUntrackedDefault(tx, organizationId, before.quotaPeriod, now);
    // El aviso dice lo que se ha decidido, también lo que espera al curso siguiente (el email explica que lo concedido se respeta).
    // Se compara con lo ya decidido (lo que espera al curso siguiente incluido): guardar otra vez lo mismo no vuelve a avisar ni mueve la fecha (auditoría financiera del 5.18).
    const decided = { ...before, exemptLimitCents: before.exemptLimitNextCents ?? before.exemptLimitCents, maintAnnualCapCents: before.maintAnnualCapNextCents ?? before.maintAnnualCapCents };
    const emailsQueued = await noticeEntityTariffChange(tx, organizationId, tariffNoticeChanges(decided, { ...data, exemptLimitCents: values.exemptLimitCents, maintAnnualCapCents: values.maintAnnualCapCents }), now);
    await audit(tx, actor, organizationId, 'organization.tariffs_updated', 'Organization', organizationId, { before, after: data, emailsQueued }, meta);
  });
}

/** Categoría que se pasa a exenta (0 %) o a por tramos para esta entidad. Una global se «sobrescribe» con una fila propia del mismo nombre. */
export async function setOrganizationCategoryRule(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<void> {
  assertVerifiedSuperadmin(actor, 'organization.category_rule', now);
  const parsed = categoryRuleSchema.safeParse(raw);
  if (!parsed.success) throw new OrgAdminRejectedError('INVALID', ['name']);
  const { name, rule } = parsed.data;
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.category_rule', now);
    await lockOrganization(tx, organizationId, now);
    const own = await tx.organizationCategory.findUnique({ where: { organizationId_name: { organizationId, name } }, select: { id: true, rule: true } });
    if (own) {
      await tx.organizationCategory.update({ where: { id: own.id }, data: { rule } });
    } else {
      const global = await tx.globalCategory.findUnique({ where: { name }, select: { icon: true } });
      if (!global) throw new OrgAdminRejectedError('CATEGORY_NOT_FOUND', ['name']);
      await tx.organizationCategory.create({ data: { organizationId, name, icon: global.icon, rule, isCustom: false } });
    }
    await audit(tx, actor, organizationId, 'organization.category_rule_set', 'Organization', organizationId, { name, rule, before: own?.rule ?? null }, meta);
  });
}

/** Categoría propia nueva de la entidad (el nombre no puede repetir una suya ni una global: para cambiar una global se usa su regla). */
export async function addOrganizationCategory(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<void> {
  assertVerifiedSuperadmin(actor, 'organization.category_add', now);
  const parsed = categorySchema.safeParse(raw);
  if (!parsed.success) throw new OrgAdminRejectedError('INVALID', invalidRuleFields(parsed.error));
  const { name, icon, rule } = parsed.data;
  try {
    await inTransaction(db, async (tx) => {
      await revalidateActor(tx, actor, 'organization.category_add', now);
      await lockOrganization(tx, organizationId, now);
      if (await tx.globalCategory.findUnique({ where: { name }, select: { id: true } })) throw new OrgAdminRejectedError('CATEGORY_EXISTS', ['name']);
      await tx.organizationCategory.create({ data: { organizationId, name, icon, rule, isCustom: true } });
      await audit(tx, actor, organizationId, 'organization.category_added', 'Organization', organizationId, { name, rule }, meta);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new OrgAdminRejectedError('CATEGORY_EXISTS', ['name']);
    throw error;
  }
}
