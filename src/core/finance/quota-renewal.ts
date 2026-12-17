import { courseStartDedupeKey, weeklyGapPassed } from '@/core/entity/reminder-rules';
import { notifySigners } from '@/core/jobs/notify';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { remindableOrganizationWhere } from '@/repositories/entity-standing';
import { inTransaction, type Db } from '@/lib/db';
import { isLaterAcademicYear } from './academic-year';
import { grantExemptionLot, liveExemptionLots, syncExemptionLots, validityMonths } from './exemption-lots';
import { courseExemptionStart, lastValidDayOf } from './exemption-rules';

/**
 * Renovación anual de cupos (tarea `QUOTA_RENEWAL`): al empezar un curso nuevo, el exento vuelve a su límite, la beca de la medalla
 * actual se repone, el mantenimiento pagado y las campañas cerradas del año vuelven a 0. Solo avanza (`newPeriod` debe ser posterior al curso
 * actual) y la escritura es condicional al curso leído, así que dos ejecuciones simultáneas renuevan una sola vez. Las reservas del curso anterior
 * no abonan al nuevo (`releaseInitiativeQuotas` lo comprueba con `quotaReservedPeriod`).
 *
 * **Partes con plazo (Sprint 5.18a2, decisiones 135 y 137):** lo que quedaba del curso anterior se cierra, y el exento y la beca del curso nuevo nacen como dos partes
 * que cuentan desde el 1 de septiembre (o desde el alta, si es posterior) y valen los meses del motor de reglas. Si la renovación llega tarde y una parte ya nace
 * vencida, se cierra al momento. Quienes firman reciben un aviso con lo que tienen y hasta cuándo (`exemption.granted`). La exención por recomendación (Sprint 5.25e)
 * se cierra con las demás y su caché vuelve a 0: no pasa al curso nuevo (decisión del promotor del 2026-12-17).
 *
 * Una entidad **sin curso asignado** (`quotaPeriod === null`, p. ej. recién creada) no recibe una reposición: sus cupos ya son los del curso en que
 * se creó y ya pueden haberse gastado. Solo se le asigna el curso vigente, a sus reservas abiertas (hechas sin curso) y a sus partes el mismo, para que si la
 * campaña se cancela el cupo siga abonándose. Si no, la entidad recibiría el exento dos veces en un mismo curso.
 * Cada cambio queda en `AuditLog` dentro de la misma transacción. `courseStart: false` (la publicación de una campaña) manda el aviso de los cupos sin la invitación a
 * preparar la primera campaña: quien la está publicando no la necesita.
 */
export async function renewOrganizationQuotas(db: Db, organizationId: string, newPeriod: string, now: Date = new Date(), options: { courseStart?: boolean } = {}): Promise<{ renewed: boolean }> {
  return inTransaction(db, async (tx) => {
    // Se bloquea la fila de la entidad antes de leer el límite global, pero solo cuando de verdad toca renovar (el Estudio llama aquí en cada vista y no debe esperar
    // ni cambiar `updatedAt`, que da la fecha de modificación del sitemap): un guardado del motor de reglas a la vez (que bloquea la global y las entidades antes de
    // propagar) se ordena con la renovación, que así nunca escribe un límite global ya viejo (auditoría financiera del 5.3, M-A y N2).
    const { count: due } = await tx.organization.updateMany({ where: { id: organizationId, OR: [{ quotaPeriod: null }, { quotaPeriod: { lt: newPeriod } }] }, data: { updatedAt: new Date() } });
    if (due === 0) return { renewed: false };
    const current = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { quotaPeriod: true, medalRank: true, exemptLimitCents: true, customRules: true, createdAt: true, exemptLimitNextCents: true, maintAnnualCapNextCents: true } });
    if (!isLaterAcademicYear(newPeriod, current.quotaPeriod)) return { renewed: false };
    const audit = (action: string, extra: Record<string, unknown> = {}) =>
      tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId, action, targetType: 'Organization', targetId: organizationId, metadataJson: { period: newPeriod, ...extra } as never } });

    if (current.quotaPeriod === null) {
      const assigned = await tx.organization.updateMany({ where: { id: organizationId, quotaPeriod: null }, data: { quotaPeriod: newPeriod } });
      if (assigned.count !== 1) return { renewed: false };
      await tx.initiative.updateMany({ where: { organizationId, quotaReservedAt: { not: null }, quotaReleasedAt: null, quotaReservedPeriod: null }, data: { quotaReservedPeriod: newPeriod } });
      await tx.exemptionLot.updateMany({ where: { organizationId, period: null }, data: { period: newPeriod } });
      await audit('quota.period_assigned');
      return { renewed: true };
    }

    const tier = await tx.medalTierConfig.findUnique({ where: { rank: current.medalRank }, select: { grantCents: true } });
    // Una entidad sin tarifa propia empieza el curso con el límite **global** de ese momento: si el límite global bajó por debajo de lo que gastó el curso anterior,
    // su copia se quedó en lo gastado (`saveGlobalRules`) y no debe arrastrar ese límite más alto para siempre (auditoría financiera del 5.3, I1). La de tarifa propia conserva el suyo.
    const global = current.customRules ? null : await tx.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: { exemptLimitCents: true } });
    // Lo que el Super-Admin dejó para este curso (decisión 87, Sprint 5.18: bajar el exento de la ficha 360º o subir el tope del mantenimiento) entra ahora.
    const exemptLimitCents = global?.exemptLimitCents ?? current.exemptLimitNextCents ?? current.exemptLimitCents;
    const medalGrantCents = tier?.grantCents ?? 0;
    const { count } = await tx.organization.updateMany({
      where: { id: organizationId, quotaPeriod: current.quotaPeriod },
      data: {
        quotaPeriod: newPeriod,
        exemptLimitCents,
        exemptRemainingCents: exemptLimitCents,
        exemptLimitNextCents: null,
        ...(current.maintAnnualCapNextCents !== null ? { maintAnnualCapCents: current.maintAnnualCapNextCents } : {}),
        maintAnnualCapNextCents: null,
        medalGrantAvailableCents: medalGrantCents,
        medalGrantCourseCents: medalGrantCents,
        medalGrantUsedInTitle: null,
        referralExemptRemainingCents: 0,
        maintPaidCents: 0,
        completedThisYear: 0
      }
    });
    if (count !== 1) return { renewed: false };

    // Lo que quedaba del curso anterior se cierra (nunca pasa al nuevo) y nacen las partes del curso nuevo.
    const closing = await tx.exemptionLot.findMany({ where: { organizationId, expiredAt: null, NOT: { period: newPeriod } }, select: { id: true, remainingCents: true } });
    for (const lot of closing) await tx.exemptionLot.update({ where: { id: lot.id }, data: { expiredAt: now, expiredCents: lot.remainingCents, remainingCents: 0 } });
    const months = await validityMonths(tx);
    const startsAt = courseExemptionStart(newPeriod, current.createdAt, now);
    await grantExemptionLot(tx, { organizationId, kind: 'DEFAULT', source: 'COURSE_RENEWAL', period: newPeriod, cents: exemptLimitCents, startsAt, months });
    await grantExemptionLot(tx, { organizationId, kind: 'MEDAL', source: 'COURSE_RENEWAL', period: newPeriod, cents: medalGrantCents, startsAt, months });
    await audit('quota.renewed', { closedCents: closing.reduce((sum, lot) => sum + lot.remainingCents, 0) });
    // Una renovación tardía puede traer partes ya vencidas: se cierran aquí mismo.
    await syncExemptionLots(tx, organizationId, now);
    // Inicio de curso (N168, Sprint 5.25e): la invitación va con el aviso la renueve quien la renueve (la tarea diaria, el Estudio u otra entidad que publica);
    // antes solo la tarea diaria la pedía y, si alguien abría el Estudio primero, el curso empezaba sin ella. Al publicar la propia entidad, sin invitación.
    await notifyGrantedLots(tx, organizationId, newPeriod, now, { courseStart: options.courseStart ?? true });
    return { renewed: true };
  });
}

/**
 * **Inicio de curso (Sprint 5.25d, R-26):** con `courseStart` (lo pide cada cambio de curso, sea quien sea quien lo hace, salvo la publicación de una campaña de la propia entidad: N168, Sprint 5.25e; nunca el alta), quien tenga el correo confirmado y no
 * se haya dado de baja de los recordatorios (LSSI art. 21) recibe además la invitación a preparar la primera campaña, con su enlace de baja, y ese envío cuenta para el tope de un recordatorio
 * por semana. El aviso sale sin invitación si ya se envió un recordatorio esta semana, a un colegio con ánimo de lucro (no publica campañas) y a las entidades
 * suspendidas, que se van o con deuda vencida.
 */
async function canInviteToCampaign(tx: Db, organizationId: string, now: Date): Promise<boolean> {
  const organization = await tx.organization.findFirst({ where: { id: organizationId, ...remindableOrganizationWhere(now) }, select: { legalForm: true } });
  if (!organization || isForProfitSchool(organization.legalForm)) return false;
  const last = await tx.entityReminder.findFirst({ where: { organizationId }, orderBy: { sentAt: 'desc' }, select: { sentAt: true } });
  return weeklyGapPassed(last?.sentAt ?? null, now);
}

/** Aviso a quienes firman con lo que tienen sin comisión y hasta cuándo (`exemption.granted`): al empezar el curso y al darse de alta. Una vez por entidad y curso. */
export async function notifyGrantedLots(tx: Db, organizationId: string, period: string | null, now: Date, options: { courseStart?: boolean } = {}): Promise<number> {
  const lots = await liveExemptionLots(tx, organizationId, period, now);
  if (lots.length === 0) return 0;
  const subject = `${organizationId}:${period ?? 'signup'}`;
  const parts = lots.map((lot) => ({ kind: lot.kind, cents: lot.remainingCents, lastDay: lastValidDayOf(lot.expiresAt) }));
  const invite = options.courseStart === true && period !== null && (await canInviteToCampaign(tx, organizationId, now));
  if (!invite) return notifySigners(tx, organizationId, 'exemption.granted', subject, { parts });
  const invited = await notifySigners(tx, organizationId, 'exemption.granted', subject, { parts, courseStart: true }, { entityRemindersOffAt: null, emailVerified: true });
  if (invited > 0) {
    await tx.entityReminder.createMany({ data: [{ organizationId, kind: 'COURSE_START', dedupeKey: courseStartDedupeKey(organizationId, period), sentAt: now }], skipDuplicates: true });
  }
  return invited + (await notifySigners(tx, organizationId, 'exemption.granted', subject, { parts }, { OR: [{ entityRemindersOffAt: { not: null } }, { emailVerified: false }] }));
}
