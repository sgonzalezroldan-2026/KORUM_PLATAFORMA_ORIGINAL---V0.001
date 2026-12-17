import { academicYearFor } from '@/core/finance/academic-year';
import { syncExemptionLots } from '@/core/finance/exemption-lots';
import { EXEMPTION_REMINDER_DAYS, lastValidDayOf } from '@/core/finance/exemption-rules';
import { renewOrganizationQuotas } from '@/core/finance/quota-renewal';
import { inTransaction } from '@/lib/db';
import { sweepReferralExemptions } from '@/services/entity/referral-exemption.service';
import { notifySigners } from '../notify';
import type { JobHandler } from '../job-types';

/** Páginas como máximo por ejecución: cota de seguridad (100 por página); lo que quede lo recoge la siguiente ejecución. */
const MAX_PAGES = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `QUOTA_RENEWAL`: cada entidad cuyo curso de cupos ya no es el vigente pasa al nuevo (exento, beca de medalla, mantenimiento y campañas
 * cerradas del año). Recorre **todas** las pendientes en una sola ejecución —el hueco entre el cambio de curso y la renovación de una entidad no
 * puede durar días—, y repetirla no hace nada porque cada entidad solo avanza de curso una vez. Una entidad sin curso asignado solo recibe el
 * curso, sin reposición (ver `renewOrganizationQuotas`). Además, publicar una campaña renueva su entidad si hace falta
 * (`reserveInitiativeQuotas`), así que ni siquiera las horas hasta esta tarea regalan cupo del curso anterior. Cada cambio deja su línea en
 * `AuditLog` (`quota.renewed` o `quota.period_assigned`).
 *
 * **Caducidad (Sprint 5.18a2, decisión 135):** después cierra las partes de la exención que ya han vencido (`exemption.expired`; publicar y el Estudio también las
 * cierran al usarlas) y avisa a quienes firman 15 días antes de que caduque lo que no han usado, una vez por entidad y fecha (`exemption.expiringSoon`).
 * Al final decide las recomendaciones pendientes cuya entidad ya publicó (`sweepReferralExemptions`, Sprint 5.25e).
 */
export const quotaRenewalHandler: JobHandler = async ({ db, now, batchSize, deadline }) => {
  const period = academicYearFor(now);
  let processed = 0;
  let renewed = 0;
  let hasMore = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const stale = await db.organization.findMany({
      where: { archivedAt: null, OR: [{ quotaPeriod: null }, { quotaPeriod: { lt: period } }] },
      orderBy: { id: 'asc' },
      take: batchSize,
      select: { id: true }
    });
    if (stale.length === 0) break;
    let progressed = 0;
    for (const { id } of stale) {
      processed += 1;
      const result = await renewOrganizationQuotas(db, id, period, now);
      if (!result.renewed) continue;
      progressed += 1;
      renewed += 1;
    }
    // Si una página entera no avanzó (entidades que no se pueden renovar), no se vuelve a pedir la misma: se evita un bucle sin fin.
    if (progressed === 0) break;
    hasMore = page === MAX_PAGES - 1;
  }

  // Partes vencidas: una transacción por entidad, con su bloqueo y su auditoría.
  let expired = 0;
  const due = await db.exemptionLot.findMany({ where: { expiredAt: null, expiresAt: { lte: now } }, distinct: ['organizationId'], select: { organizationId: true }, take: batchSize * MAX_PAGES });
  for (const { organizationId } of due) {
    const result = await inTransaction(db, (tx) => syncExemptionLots(tx, organizationId, now));
    expired += result.expired.length;
  }

  // Recordatorio de los 15 días: lo que queda sin usar de las partes que caducan pronto, agrupado por entidad y fecha. La marca evita repetirlo.
  let reminded = 0;
  const soon = await db.exemptionLot.findMany({
    where: { expiredAt: null, reminderSentAt: null, remainingCents: { gt: 0 }, expiresAt: { gt: now, lte: new Date(now.getTime() + EXEMPTION_REMINDER_DAYS * DAY_MS) }, organization: { archivedAt: null } },
    orderBy: [{ organizationId: 'asc' }, { expiresAt: 'asc' }, { id: 'asc' }],
    take: batchSize * MAX_PAGES,
    select: { id: true, organizationId: true, kind: true, remainingCents: true, expiresAt: true, period: true, organization: { select: { quotaPeriod: true } } }
  });
  const groups = new Map<string, typeof soon>();
  for (const lot of soon) {
    if ((lot.period ?? null) !== (lot.organization.quotaPeriod ?? null)) continue;
    const key = `${lot.organizationId}|${lastValidDayOf(lot.expiresAt)}`;
    groups.set(key, [...(groups.get(key) ?? []), lot]);
  }
  for (const [key, lots] of groups) {
    const [organizationId = '', lastDay = ''] = key.split('|');
    await inTransaction(db, async (tx) => {
      const { count } = await tx.exemptionLot.updateMany({ where: { id: { in: lots.map((lot) => lot.id) }, reminderSentAt: null }, data: { reminderSentAt: now } });
      if (count === 0) return;
      await notifySigners(tx, organizationId, 'exemption.expiringSoon', `${organizationId}:${lastDay}`, { parts: lots.map((lot) => ({ kind: lot.kind, cents: lot.remainingCents, lastDay })) });
      reminded += 1;
    });
  }
  // Exención por recomendación (Sprint 5.25e): las recomendaciones cuya entidad ya publicó y que se quedaron sin decidir (un fallo tras publicar, o publicadas justo
  // antes del corte del curso) se deciden ahora, con los cupos ya renovados.
  const referrals = await sweepReferralExemptions(db, now, batchSize, deadline);
  return { processed, hasMore, detail: { renewed, expired, reminded, referralsDecided: referrals.decided, referralsFailed: referrals.failed } };
};
