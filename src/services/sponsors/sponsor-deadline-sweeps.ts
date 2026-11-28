import { PAID_RENEWAL_WHERE } from '@/core/sponsors/sponsor-mode-rules';
import { notifySigners } from '@/core/jobs/notify';
import { decisionReminderDue, DECISION_REMINDER_DAYS, INVOICE_REMINDER_DAYS, INVOICE_REMINDER_WINDOW_DAYS, invoiceReminderDue } from '@/core/sponsors/sponsor-deadline-rules';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { releaseHeldRenewalInTx } from '@/services/payments/sponsor-renewal-events';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { ADMITTED_SPONSOR_STATUSES } from './sponsor-category';
import { admitTacitly } from './sponsor-moderation.service';

/**
 * Plazos diarios de los comercios en modo publicidad (Sprint 5.16c), dentro de la tarea `CREDIT_POOL_EXPIRY`. Cada comercio en su propia transacción: el fallo de uno
 * no deja sin tratar a los demás (se informa y se reintenta al día siguiente). Los avisos no llevan datos del comercio en la clave, y cada uno sale una sola vez.
 *
 * - `admitUndecided`: sin decisión en 14 días, el comercio queda admitido (decisión 78), salvo con la entidad o la campaña suspendida (decisión 119).
 * - `remindUndecided`: avisos a quienes firman a 7, 3 y 1 días del final del plazo, que dicen qué pasará. Con la suspensión, el plazo está parado y no se avisa.
 * - `remindEntityInvoices`: recordatorios de subir la factura de la entidad a los 3, 7 y 14 días de admitirlo (decisión 120).
 * - `releaseHeldRenewals`: la renovación pagada dos veces cuyos 14 días pasaron sin pedir la devolución vale como la del año siguiente (decisión 25).
 * - `noticeEndedBadges`: el día que termina un distintivo sin renovar, el comercio recibe el aviso de que lo retire del escaparate (`L-038`). Quien recibe ese día
 *   el enlace de renovación lo lee en ese mismo email.
 */

const DAY_MS = 86_400_000;
const CHARGED = { paidAt: { not: null }, contribution: { status: 'COMPLETED' as const } };
/** Con la entidad o su campaña suspendida el plazo está parado (decisión 119): se dejan fuera en la consulta, para que no ocupen el lote de los demás (auditoría H4). */
const NOT_SUSPENDED = {
  organization: { suspensions: { none: { liftedAt: null, initiativeId: null } } },
  OR: [{ initiativeId: null }, { initiative: { suspensions: { none: { liftedAt: null } } } }]
};
/** Un distintivo terminado hace más de esto ya no recibe el aviso del cartel: la tarea no corrió esos días y el aviso llegaría tarde. */
const BADGE_ENDED_NOTICE_DAYS = 7;

export interface DeadlineSweepResult {
  tacitlyAdmitted: number;
  decisionReminders: number;
  invoiceReminders: number;
  heldReleased: number;
  badgesEnded: number;
  deadlineErrors: number;
}

async function suspendedScopes(db: Db, organizationIds: string[]): Promise<{ organizations: Set<string>; initiatives: Set<number> }> {
  if (organizationIds.length === 0) return { organizations: new Set(), initiatives: new Set() };
  const rows = await db.organizationSuspension.findMany({ where: { liftedAt: null, organizationId: { in: organizationIds } }, select: { organizationId: true, initiativeId: true } });
  return { organizations: new Set(rows.filter((row) => row.initiativeId === null).map((row) => row.organizationId)), initiatives: new Set(rows.flatMap((row) => (row.initiativeId === null ? [] : [row.initiativeId]))) };
}

async function admitUndecided(db: Db, now: Date, limit: number, hmacSecret: string, result: DeadlineSweepResult): Promise<void> {
  const due = await db.sponsor.findMany({ where: { ...CHARGED, ...NOT_SUSPENDED, organization: { archivedAt: null, suspensions: NOT_SUSPENDED.organization.suspensions }, status: 'PENDING', mode: 'ADVERTISING', decisionDeadlineAt: { lte: now } }, orderBy: { decisionDeadlineAt: 'asc' }, take: limit, select: { id: true } });
  for (const { id } of due) {
    try {
      if (await admitTacitly(db, id, { hmacSecret }, now)) result.tacitlyAdmitted += 1;
    } catch (error) {
      result.deadlineErrors += 1;
      reportError(error, { stage: 'sponsor-tacit-admission', sponsorId: id });
    }
  }
}

async function remindUndecided(db: Db, now: Date, limit: number, result: DeadlineSweepResult): Promise<void> {
  const horizon = new Date(now.getTime() + Math.max(...DECISION_REMINDER_DAYS) * DAY_MS);
  const waiting = await db.sponsor.findMany({
    where: { ...CHARGED, ...NOT_SUSPENDED, status: 'PENDING', mode: 'ADVERTISING', decisionDeadlineAt: { gt: now, lte: horizon } },
    orderBy: { decisionDeadlineAt: 'asc' },
    take: limit,
    select: { id: true, organizationId: true, initiativeId: true, amountCents: true, decisionDeadlineAt: true }
  });
  const suspended = await suspendedScopes(db, [...new Set(waiting.map((row) => row.organizationId))]);
  for (const sponsor of waiting) {
    if (!sponsor.decisionDeadlineAt || suspended.organizations.has(sponsor.organizationId) || (sponsor.initiativeId !== null && suspended.initiatives.has(sponsor.initiativeId))) continue;
    const days = decisionReminderDue(sponsor.decisionDeadlineAt, now);
    if (days === null) continue;
    const deadline = sponsor.decisionDeadlineAt.toISOString();
    // La fecha del plazo va en la clave: si una suspensión lo alarga, los avisos del plazo nuevo vuelven a salir.
    result.decisionReminders += await notifySigners(db, sponsor.organizationId, 'sponsor.decisionReminder', `sponsor:${sponsor.id}:${days}:${deadline.slice(0, 10)}`, { sponsorId: sponsor.id, amountCents: sponsor.amountCents, deadline, days });
  }
}

async function remindEntityInvoices(db: Db, now: Date, limit: number, result: DeadlineSweepResult): Promise<void> {
  const oldest = new Date(now.getTime() - (Math.max(...INVOICE_REMINDER_DAYS) + INVOICE_REMINDER_WINDOW_DAYS) * DAY_MS);
  const newest = new Date(now.getTime() - Math.min(...INVOICE_REMINDER_DAYS) * DAY_MS);
  const missing = await db.sponsor.findMany({
    where: { ...CHARGED, mode: 'ADVERTISING', entityVatCents: { gt: 0 }, status: { in: [...ADMITTED_SPONSOR_STATUSES] }, entityInvoiceFileId: null, duplicateHeldUntil: null, admittedAt: { gte: oldest, lte: newest } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, organizationId: true, amountCents: true, entityVatCents: true, admittedAt: true }
  });
  for (const sponsor of missing) {
    if (!sponsor.admittedAt) continue;
    const days = invoiceReminderDue(sponsor.admittedAt, now);
    if (days === null) continue;
    result.invoiceReminders += await notifySigners(db, sponsor.organizationId, 'sponsor.invoiceReminder', `sponsor:${sponsor.id}:invoice:${days}`, { sponsorId: sponsor.id, amountCents: sponsor.amountCents, entityVatCents: sponsor.entityVatCents, days });
  }
}

async function releaseHeldRenewals(db: Db, now: Date, limit: number, invoicing: InvoicingContext | undefined, result: DeadlineSweepResult): Promise<void> {
  // Con la entidad suspendida su página puede estar oculta y el comercio no llegaría al botón: se espera, y al levantarse le quedan al menos 7 días.
  // Solo cuenta la suspensión de la entidad: la campaña de referencia del cobro no es la dueña de ese dinero (auditoría del 5.16c, N2).
  const due = await db.sponsor.findMany({ where: { status: 'CREDIT_POOL', duplicateHeldUntil: { lte: now }, organization: NOT_SUSPENDED.organization }, orderBy: { id: 'asc' }, take: limit, select: { id: true } });
  for (const { id } of due) {
    try {
      if (await inTransaction(db, (tx) => releaseHeldRenewalInTx(tx, id, now, invoicing))) result.heldReleased += 1;
    } catch (error) {
      result.deadlineErrors += 1;
      reportError(error, { stage: 'sponsor-duplicate-release', sponsorId: id });
    }
  }
}

async function noticeEndedBadges(db: Db, now: Date, limit: number, result: DeadlineSweepResult): Promise<void> {
  const ended = await db.sponsor.findMany({
    where: {
      ...CHARGED,
      mode: 'ADVERTISING',
      amplifiesId: null,
      duplicateHeldUntil: null,
      status: { in: [...ADMITTED_SPONSOR_STATUSES] },
      expiresAt: { lte: now, gt: new Date(now.getTime() - BADGE_ENDED_NOTICE_DAYS * DAY_MS) },
      renewals: { none: PAID_RENEWAL_WHERE },
      // Quien recibe hoy el enlace de renovación lee en él lo del cartel (`queueRenewalLinks`): aquí, los demás.
      OR: [{ autoRenew: false }, { renewalOptOutAt: { not: null } }, { organization: { sponsorMode: 'DONATION' } }, { organization: { archivedAt: { not: null } } }]
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, organizationId: true, email: true, expiresAt: true, organization: { select: { contentLocale: true } }, contribution: { select: { locale: true } } }
  });
  if (ended.length === 0) return;
  const { count } = await db.outboxMessage.createMany({
    data: ended.map((sponsor) => ({
      idempotencyKey: `sponsor.badgeEnded:${sponsor.id}:${sponsor.expiresAt.toISOString().slice(0, 10)}`,
      templateKey: 'sponsor.badgeEnded',
      locale: sponsor.contribution?.locale ?? sponsor.organization.contentLocale,
      toAddress: sponsor.email,
      organizationId: sponsor.organizationId,
      payloadJson: { sponsorId: sponsor.id, endedAt: sponsor.expiresAt.toISOString() }
    })),
    skipDuplicates: true
  });
  result.badgesEnded += count;
}

/** Todos los plazos del día. Cada paso es independiente: si uno falla entero, los demás se hacen igual y el error se informa. */
export async function sweepSponsorDeadlines(db: Db, now: Date, limit: number, hmacSecret: string, invoicing?: InvoicingContext): Promise<DeadlineSweepResult> {
  const result: DeadlineSweepResult = { tacitlyAdmitted: 0, decisionReminders: 0, invoiceReminders: 0, heldReleased: 0, badgesEnded: 0, deadlineErrors: 0 };
  const steps: Array<[string, () => Promise<void>]> = [
    ['sponsor-tacit-admissions', () => admitUndecided(db, now, limit, hmacSecret, result)],
    ['sponsor-decision-reminders', () => remindUndecided(db, now, limit, result)],
    ['sponsor-invoice-reminders', () => remindEntityInvoices(db, now, limit, result)],
    ['sponsor-held-renewals', () => releaseHeldRenewals(db, now, limit, invoicing, result)],
    ['sponsor-badges-ended', () => noticeEndedBadges(db, now, limit, result)]
  ];
  for (const [stage, run] of steps) {
    try {
      await run();
    } catch (error) {
      result.deadlineErrors += 1;
      reportError(error, { stage });
    }
  }
  return result;
}
