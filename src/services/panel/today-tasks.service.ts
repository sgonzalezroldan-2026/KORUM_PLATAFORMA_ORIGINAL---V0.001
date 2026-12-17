import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { citesCase, evidenceDueDate } from '@/core/finance/chargeback-case-review-rules';
import { calendarDaysBetween } from '@/core/finance/entity-debt-rules';
import { ideaNeedsMe, sponsorNeedsMe } from '@/core/panel/approvals-turn';
import { sortTodayTasks, TODAY_SOON_DAYS, type TodayTask } from '@/core/panel/today-tasks';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { madridIsoDate } from '@/core/studio/studio-draft';
import type { KorumPrismaClient } from '@/lib/prisma';
import { findFundRequestBlockingSuspension, hasUnsettledOverdueDebt } from '@/repositories/entity-standing';
import { listSigners } from '@/repositories/organization.repository';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';
import { loadActivityFund } from './activity-fund-data';
import { loadApprovalsData } from './approvals-data';
import { loadCampaignPayouts } from './campaign-payouts-data';
import { loadSponsorModeration } from './sponsor-moderation-data';

/**
 * Las tareas de «Hoy toca» de la portada del panel (Sprint 5.25b, R-11). Para las firmas y el dinero usa **los mismos cargadores** que Aprobaciones,
 * Liquidaciones y el Fondo, así que nunca dice algo distinto de lo que se ve al entrar. Con la entidad o una campaña suspendidas no se ofrece lo que el
 * servidor rechazaría; lo que sí se puede hacer suspendida (documentos, segunda firma, PIN de la puerta, pagar la deuda) sigue saliendo.
 */

const DAY_MS = 86_400_000;

/** La consulta pide un día de más y luego se cuenta en días de calendario de España, que son los que se enseñan. */
const soonQueryLimit = (now: Date): Date => new Date(now.getTime() + (TODAY_SOON_DAYS + 1) * DAY_MS);
const soon = (now: Date, date: Date): boolean => calendarDaysBetween(now, date) <= TODAY_SOON_DAYS;

interface Holds {
  /** La entidad entera está suspendida (por cualquier motivo). */
  entity: boolean;
  /** La página de la entidad no está a la vista: compartir su enlace no sirve. */
  hidden: boolean;
  initiatives: Set<number>;
  hiddenInitiatives: Set<number>;
}

async function loadHolds(db: KorumPrismaClient, organizationId: string): Promise<Holds> {
  const rows = await db.organizationSuspension.findMany({ where: { organizationId, liftedAt: null }, select: { initiativeId: true, hidesPublic: true } });
  const whole = rows.filter((row) => row.initiativeId === null);
  const perInitiative = rows.filter((row) => row.initiativeId !== null);
  return {
    entity: whole.length > 0,
    hidden: whole.some((row) => row.hidesPublic),
    initiatives: new Set(perInitiative.map((row) => row.initiativeId!)),
    hiddenInitiatives: new Set(perInitiative.filter((row) => row.hidesPublic).map((row) => row.initiativeId!))
  };
}

async function expiredTasks(db: KorumPrismaClient, organizationId: string, holds: Holds, now: Date): Promise<TodayTask[]> {
  // Decidir (devolver o votar) está bloqueado con la entidad o la campaña suspendidas; el plazo sigue (decisión 126) y lo dice el aviso de suspensión.
  if (holds.entity) return [];
  const rows = await db.initiative.findMany({ where: { organizationId, status: 'EXPIRED' }, select: { id: true, title: true, expiredRefundAt: true } });
  return rows.flatMap((row): TodayTask[] => {
    if (holds.initiatives.has(row.id)) return [];
    const left = row.expiredRefundAt ? calendarDaysBetween(now, row.expiredRefundAt) : null;
    // El día de la devolución ya llegó: no hay nada que decidir.
    if (left !== null && left <= 0) return [];
    return [{ kind: 'EXPIRED_DECIDE', initiativeId: row.id, title: row.title, daysLeft: left }];
  });
}

/** Contracargos en los que KORUM pidió información y el plazo sigue abierto; se quita al escribir por el buzón prioritario citando la referencia. */
async function chargebackTasks(db: KorumPrismaClient, organizationId: string, now: Date): Promise<TodayTask[]> {
  const cases = await db.chargebackCase.findMany({
    where: { organizationId, status: 'OPEN', claimableCents: { gt: 0 }, entityAskedAt: { not: null } },
    select: { id: true, openedAt: true, initiative: { select: { title: true } } }
  });
  if (cases.length === 0) return [];
  const today = madridIsoDate(now);
  const open = cases.flatMap((row) => {
    const daysLeft = Math.round((Date.parse(evidenceDueDate(row.openedAt)) - Date.parse(today)) / DAY_MS);
    return daysLeft < 0 ? [] : [{ ...row, daysLeft }];
  });
  if (open.length === 0) return [];
  const tickets = await db.supportTicket.findMany({
    where: {
      organizationId,
      fromOrganization: true,
      target: 'SUPERADMIN',
      createdAt: { gte: new Date(Math.min(...open.map((row) => row.openedAt.getTime()))) },
      OR: [{ subject: { contains: 'CB-', mode: 'insensitive' } }, { message: { contains: 'CB-', mode: 'insensitive' } }]
    },
    select: { subject: true, message: true, createdAt: true }
  });
  return open
    .filter((row) => !tickets.some((ticket) => ticket.createdAt >= row.openedAt && citesCase(`${ticket.subject}\n${ticket.message}`, row.id)))
    .map((row): TodayTask => ({ kind: 'CHARGEBACK_INFO', targetId: row.id, title: row.initiative.title, daysLeft: row.daysLeft }));
}

/** Campañas al 0 % que la revisión rechazó y siguen en el Estudio sin volver a enviarse. */
async function rejectedReviewTasks(db: KorumPrismaClient, organizationId: string, holds: Holds): Promise<TodayTask[]> {
  if (holds.entity) return [];
  const rows = await db.initiative.findMany({
    // Si el borrador ya pasó a una categoría con comisión, no queda nada que corregir.
    where: { organizationId, status: 'BUDGETING', bracketRateAppliedBps: 0, exemptReviews: { some: { status: 'REJECTED' } } },
    select: { id: true, title: true, exemptReviews: { orderBy: { id: 'desc' }, take: 1, select: { status: true } } }
  });
  return rows
    .filter((row) => !holds.initiatives.has(row.id) && row.exemptReviews[0]?.status === 'REJECTED')
    .map((row): TodayTask => ({ kind: 'EXEMPT_REJECTED', initiativeId: row.id, title: row.title }));
}

async function ideaTasks(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, holds: Holds, now: Date): Promise<TodayTask[]> {
  // Con la entidad suspendida no se aprueba ni se firma ninguna idea.
  if (holds.entity) return [];
  if ((await db.idea.count({ where: { organizationId, phase: { in: ['PHASE0_MOD', 'PUBLIC_VOTING', 'DOUBLE_CHECK'] } } })) === 0) return [];
  // La misma regla que «Te toca a ti» de Aprobaciones: nada puede salir allí y faltar aquí.
  const { open, minVotes } = await loadApprovalsData(db, secret, actor, organizationId, now);
  const tasks: TodayTask[] = [];
  let toReview = 0;
  let attention = 0;
  for (const idea of open) {
    if (idea.doubleCheck?.mySlotOpen) tasks.push({ kind: 'SIGN', what: 'IDEA', targetId: idea.id, title: idea.title });
    else if (idea.phase === 'PHASE0_MOD') toReview += 1;
    else if (ideaNeedsMe(idea, minVotes)) attention += 1;
  }
  if (toReview > 0) tasks.push({ kind: 'IDEAS_REVIEW', count: toReview });
  if (attention > 0) tasks.push({ kind: 'IDEAS_ATTENTION', count: attention });
  return tasks;
}

async function payoutTasks(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, now: Date): Promise<TodayTask[]> {
  if ((await db.initiative.count({ where: { organizationId, status: 'GOAL_REACHED' } })) === 0) return [];
  const view = await loadCampaignPayouts(db, secret, actor, organizationId, now);
  return view.ready.flatMap((initiative): TodayTask[] => {
    const held = initiative.blockers.includes('PAYOUT_SUSPENDED') || initiative.blockers.includes('EXEMPT_SUSPENDED');
    if (held) return [];
    const pending = initiative.pending;
    if (pending) {
      // Con otra cosa bloqueándola no se puede ni rehacer ni firmar: esa otra cosa tiene su propia línea.
      if (initiative.blockers.length > 0) return [];
      // El justificante es opcional: solo estorba uno adjuntado que ya no vale (la misma regla que la tarjeta de Liquidaciones).
      if (pending.stale || pending.requestAgain !== null || (pending.invoice !== null && !pending.invoiceValid)) return [{ kind: 'PAYOUT_REDO', initiativeId: initiative.id, title: initiative.title }];
      // Con todas las firmas y sin enviar, queda pulsar «Enviar el dinero ahora».
      if (pending.slots.length > 0 && pending.signed === pending.slots.length) return [{ kind: 'CASH_PAYOUT', initiativeId: initiative.id, title: initiative.title, amountCents: pending.netPaidCents }];
      return pending.mySlotOpen ? [{ kind: 'SIGN', what: 'PAYOUT', targetId: initiative.id, title: initiative.title }] : [];
    }
    if (initiative.blockers.length > 0 || !view.payable || !view.organizationAccount || initiative.netPaidCents <= 0) return [];
    return [{ kind: 'CASH_PAYOUT', initiativeId: initiative.id, title: initiative.title, amountCents: initiative.netPaidCents }];
  });
}

async function fundTasks(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, now: Date): Promise<TodayTask[]> {
  // La misma regla con la que el servidor admite pedir y firmar el Fondo (suspensión, cierre anunciado, Fondo liberado, deuda vencida).
  if (await findFundRequestBlockingSuspension(db, organizationId, now)) return [];
  const fund = await loadActivityFund(db, secret, actor, organizationId, now);
  if (fund.pending) {
    if (fund.pending.slots.length > 0 && fund.pending.signed === fund.pending.slots.length) return fund.pending.netCents > 0 ? [{ kind: 'CASH_FUND', amountCents: fund.pending.netCents }] : [];
    return fund.pending.mySlotOpen ? [{ kind: 'SIGN', what: 'FUND', targetId: fund.pending.id, title: fund.pending.reference }] : [];
  }
  if (fund.availableCents <= 0 || !fund.payable) return [];
  const amountCents = fund.debt ? fund.debt.netCents : fund.availableCents;
  // Si la deuda se lo lleva todo, la plataforma lo cierra sola: no hay nada que cobrar.
  return amountCents > 0 ? [{ kind: 'CASH_FUND', amountCents }] : [];
}

async function closingTasks(db: KorumPrismaClient, organizationId: string, holds: Holds, now: Date): Promise<TodayTask[]> {
  if (holds.hidden) return [];
  const rows = await db.initiative.findMany({
    where: { organizationId, format: 'BUDGET', status: 'FUNDRAISING', closedEarlyAt: null, closesAt: { gt: now, lte: soonQueryLimit(now) } },
    select: { id: true, title: true, closesAt: true, goalCents: true, raisedCents: true }
  });
  return rows.flatMap((row): TodayTask[] => {
    if (holds.hiddenInitiatives.has(row.id) || row.raisedCents >= row.goalCents || !paymentsOpen(row.closesAt, now) || !soon(now, row.closesAt)) return [];
    return [{ kind: 'CLOSING_SOON', initiativeId: row.id, title: row.title, daysLeft: calendarDaysBetween(now, row.closesAt), missingCents: row.goalCents - row.raisedCents }];
  });
}

async function sponsorFollowUps(db: KorumPrismaClient, actor: SessionActor, organizationId: string, holds: Holds, now: Date): Promise<TodayTask[]> {
  if ((await db.sponsor.count({ where: { organizationId } })) === 0) return [];
  const { open, rule } = await loadSponsorModeration(db, actor, organizationId, now);
  // Lo que está por decidir ya sale en su línea: aquí, lo demás que Aprobaciones pone en «Te toca a ti».
  const mine = open.filter((sponsor) => !sponsor.needsDecision && sponsorNeedsMe(sponsor, rule === 'MANUAL'));
  const invoices = mine.filter((sponsor) => sponsor.entityInvoice !== null && sponsor.entityInvoice.uploadedAt === null).length;
  const placement = holds.entity ? 0 : mine.filter((sponsor) => rule === 'MANUAL' && sponsor.money.poolCents > 0 && sponsor.assignable.length > 0).length;
  return [...(placement > 0 ? [{ kind: 'SPONSOR_PLACEMENT' as const, count: placement }] : []), ...(invoices > 0 ? [{ kind: 'SPONSOR_INVOICES' as const, count: invoices }] : [])];
}

async function sponsorTasks(db: KorumPrismaClient, organizationId: string, holds: Holds, now: Date): Promise<TodayTask[]> {
  // Suspendida, el plazo se para y admitir está bloqueado (decisión 119).
  if (holds.entity) return [];
  const rows = await db.sponsor.findMany({
    where: { organizationId, status: 'PENDING', paidAt: { not: null }, contribution: { status: 'COMPLETED' } },
    select: { initiativeId: true, decisionDeadlineAt: true }
  });
  const open = rows.filter((row) => row.initiativeId === null || !holds.initiatives.has(row.initiativeId));
  if (open.length === 0) return [];
  const deadlines = open.flatMap((row) => (row.decisionDeadlineAt ? [Math.max(0, calendarDaysBetween(now, row.decisionDeadlineAt))] : []));
  return [{ kind: 'SPONSORS', count: open.length, daysLeft: deadlines.length > 0 ? Math.min(...deadlines) : null }];
}

async function gateTasks(db: KorumPrismaClient, organizationId: string, now: Date): Promise<TodayTask[]> {
  const rows = await db.initiative.findMany({
    where: {
      organizationId,
      format: 'TICKETING',
      status: { in: ['FUNDRAISING', 'GOAL_REACHED'] },
      closesAt: { gt: now, lte: soonQueryLimit(now) },
      OR: [{ ticketSubtype: null }, { ticketSubtype: 'EVENT' }],
      AND: [{ OR: [{ gatePinHash: null }, { gatePinExpiresAt: null }, { gatePinExpiresAt: { lte: now } }] }]
    },
    select: { id: true, title: true, closesAt: true }
  });
  return rows.filter((row) => soon(now, row.closesAt)).map((row): TodayTask => ({ kind: 'GATE_PIN', initiativeId: row.id, title: row.title, daysLeft: calendarDaysBetween(now, row.closesAt) }));
}

async function signerTasks(db: KorumPrismaClient, actor: SessionActor, organizationId: string, signatureMode: string): Promise<TodayTask[]> {
  if (signatureMode !== 'DOUBLE') return [];
  const signers = await listSigners(db, actor, organizationId);
  const second = signers.filter((signer) => signer.role === 'COSIGNER');
  if (second.some((signer) => signer.status === 'ACTIVE')) return [];
  const state = second.length === 0 ? 'MISSING' : second.some((signer) => signer.status === 'NEEDS_TWO_FACTOR') ? 'NEEDS_TWO_FACTOR' : 'INVITED';
  return [{ kind: 'SECOND_SIGNER', state }];
}

async function photoTasks(db: KorumPrismaClient, organizationId: string, holds: Holds): Promise<TodayTask[]> {
  if (holds.entity) return [];
  const rows = await db.initiative.findMany({
    where: { organizationId, format: 'BUDGET', status: 'CLOSED', afterFileId: null, NOT: { payout: { is: { OR: [{ closedByChargeAt: { not: null } }, { closedByDebtAt: { not: null } }] } } } },
    select: { id: true, title: true }
  });
  const open = rows.filter((row) => !holds.initiatives.has(row.id));
  return open.length > 0 ? [{ kind: 'PHOTOS', count: open.length, title: open.length === 1 ? open[0]!.title : null }] : [];
}

export interface TodayView {
  tasks: TodayTask[];
  /** Con la entidad o alguna campaña suspendidas no se dice «Todo al día»: hay cosas paradas que explica el aviso de suspensión. */
  suspended: boolean;
}

export async function loadTodayTasks(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, now: Date = new Date()): Promise<TodayView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'panel.view', targetType: 'Organization', targetId: organizationId });
  // El Super-Admin entra al panel a mirar: no tiene tareas de la entidad.
  if (actor.kind !== 'user' || actor.isSuperadmin) return { tasks: [], suspended: false };
  const [organization, holds, overdueDebt] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { kybStatus: true, signatureMode: true } }),
    loadHolds(db, organizationId),
    hasUnsettledOverdueDebt(db, organizationId, now)
  ]);
  const lists = await Promise.all([
    expiredTasks(db, organizationId, holds, now),
    chargebackTasks(db, organizationId, now),
    rejectedReviewTasks(db, organizationId, holds),
    ideaTasks(db, secret, actor, organizationId, holds, now),
    payoutTasks(db, secret, actor, organizationId, now),
    fundTasks(db, secret, actor, organizationId, now),
    closingTasks(db, organizationId, holds, now),
    sponsorTasks(db, organizationId, holds, now),
    sponsorFollowUps(db, actor, organizationId, holds, now),
    gateTasks(db, organizationId, now),
    signerTasks(db, actor, organizationId, organization.signatureMode),
    photoTasks(db, organizationId, holds)
  ]);
  const tasks = lists.flat();
  if (overdueDebt) tasks.push({ kind: 'DEBT_OVERDUE' });
  if (organization.kybStatus === 'PENDING' || organization.kybStatus === 'REJECTED') tasks.push({ kind: 'DOCUMENTS', rejected: organization.kybStatus === 'REJECTED' });
  return { tasks: sortTodayTasks(tasks), suspended: holds.entity || holds.initiatives.size > 0 };
}
