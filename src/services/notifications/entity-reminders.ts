import { PUBLISHED_INITIATIVE_WHERE } from '@/core/entity/referral-rules';
import {
  campaignDedupeKey,
  campaignReminderStage,
  noCampaignStage,
  organizationDedupeKey,
  sortByUrgency,
  weeklyGapPassed,
  type CampaignReminderKind,
  type NoCampaignReminderKind,
  NO_CAMPAIGN_WINDOWS
} from '@/core/entity/reminder-rules';
import { lockOrganizationRow } from '@/core/finance/exemption-lots';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { madridIsoDate } from '@/core/studio/madrid-dates';
import type { Prisma } from '@/generated/prisma/client';
import { inTransaction, type Db } from '@/lib/db';
import { remindableOrganizationWhere } from '@/repositories/entity-standing';

/**
 * Recordatorios a las entidades (Sprint 5.25d, R-26; tarea `ENTITY_REMINDERS`). Escribe a quienes firman cuando una campaña va por debajo del ritmo (a mitad
 * de plazo y en sus últimos 7 días) o cuando la entidad lleva una o tres semanas de alta sin publicar nada. Reglas del promotor (2026-12-16): como mucho uno
 * por semana y entidad, cada uno una sola vez, varias campañas en un solo email, y ninguno a quien está suspendido, se va o tiene una deuda vencida (no puede
 * publicar). Quien se dio de baja de estos recordatorios no los recibe; los avisos del servicio siguen como siempre.
 */

const DAY_MS = 86_400_000;

export interface ReminderRunResult {
  /** Entidades con algo que decir hoy. */
  processed: number;
  /** Entidades a las que se les ha escrito. */
  notified: number;
  /** Mensajes dejados en la bandeja, para enviarlos al momento. */
  messageIds: number[];
  /** Se acabó el tiempo antes de terminar. */
  hasMore: boolean;
}

export interface ReminderCampaign {
  initiativeId: number;
  title: string;
  raisedCents: number;
  goalCents: number;
  closesAt: Date;
  kind: CampaignReminderKind;
}

type Due = { organizationId: string } & ({ campaigns: ReminderCampaign[] } | { noCampaign: NoCampaignReminderKind; forProfitSchool: boolean; documentsPending: boolean });

/** Los recordatorios de la lista que ya salieron (cada uno sale una sola vez). */
async function alreadySent(db: Db, dedupeKeys: string[]): Promise<Set<string>> {
  const rows = await db.entityReminder.findMany({ where: { dedupeKey: { in: dedupeKeys } }, select: { dedupeKey: true } });
  return new Set(rows.map((row) => row.dedupeKey));
}

async function campaignsDue(db: Db, now: Date): Promise<Due[]> {
  const rows = await db.initiative.findMany({
    where: {
      format: 'BUDGET',
      status: 'FUNDRAISING',
      ticketSubtype: null,
      closedEarlyAt: null,
      closesAt: { gt: now },
      suspensions: { none: { liftedAt: null } },
      organization: remindableOrganizationWhere(now)
    },
    select: { id: true, organizationId: true, title: true, raisedCents: true, goalCents: true, closesAt: true, quotaReservedAt: true, createdAt: true },
    orderBy: { id: 'asc' }
  });
  const candidates = rows.flatMap((row) => {
    const kind = campaignReminderStage({ publishedAt: row.quotaReservedAt ?? row.createdAt, closesAt: row.closesAt, raisedCents: row.raisedCents, goalCents: row.goalCents }, now);
    return kind ? [{ organizationId: row.organizationId, initiativeId: row.id, title: row.title, raisedCents: row.raisedCents, goalCents: row.goalCents, closesAt: row.closesAt, kind }] : [];
  });
  if (candidates.length === 0) return [];
  const sent = await alreadySent(db, candidates.map((c) => campaignDedupeKey(c.initiativeId, c.kind)));
  const byOrganization = new Map<string, ReminderCampaign[]>();
  for (const { organizationId, ...campaign } of candidates) {
    if (sent.has(campaignDedupeKey(campaign.initiativeId, campaign.kind))) continue;
    byOrganization.set(organizationId, [...(byOrganization.get(organizationId) ?? []), campaign]);
  }
  return [...byOrganization].map(([organizationId, campaigns]) => ({ organizationId, campaigns: sortByUrgency(campaigns) }));
}

async function noCampaignDue(db: Db, now: Date): Promise<Due[]> {
  const widest = Math.max(...NO_CAMPAIGN_WINDOWS.map((window) => window.toDay));
  const narrowest = Math.min(...NO_CAMPAIGN_WINDOWS.map((window) => window.fromDay));
  const rows = await db.organization.findMany({
    where: {
      ...remindableOrganizationWhere(now),
      createdAt: { gte: new Date(now.getTime() - (widest + 2) * DAY_MS), lte: new Date(now.getTime() - (narrowest - 2) * DAY_MS) },
      // Nada publicado, y tampoco una campaña al 0 % esperando la revisión de KORUM: esa ya la tienen en marcha.
      initiatives: { none: { OR: [PUBLISHED_INITIATIVE_WHERE, { status: 'BUDGETING', exemptReviewDeadlineAt: { not: null } }] } }
    },
    select: { id: true, createdAt: true, legalForm: true, kybStatus: true },
    orderBy: { createdAt: 'asc' }
  });
  const due = rows.flatMap((row) => {
    const kind = noCampaignStage(row.createdAt, now);
    return kind ? [{ organizationId: row.id, noCampaign: kind, forProfitSchool: isForProfitSchool(row.legalForm), documentsPending: row.kybStatus !== 'VERIFIED' }] : [];
  });
  if (due.length === 0) return [];
  const sent = await alreadySent(db, due.map((d) => organizationDedupeKey(d.organizationId, d.noCampaign)));
  return due.filter((d) => !sent.has(organizationDedupeKey(d.organizationId, d.noCampaign)));
}

/** Lo que se apunta (un recordatorio por campaña, o uno de la entidad) y el email que sale, con su plantilla. */
function reminderMessage(due: Due, now: Date) {
  if ('campaigns' in due) {
    return {
      entries: due.campaigns.map((c) => ({ organizationId: due.organizationId, kind: c.kind, initiativeId: c.initiativeId, dedupeKey: campaignDedupeKey(c.initiativeId, c.kind), sentAt: now })),
      templateKey: 'entity.campaignPace',
      payloadJson: {
        initiativeId: due.campaigns[0]!.initiativeId,
        campaigns: due.campaigns.map((c) => ({ initiativeId: c.initiativeId, title: c.title, raisedCents: c.raisedCents, goalCents: c.goalCents, closesAt: c.closesAt.toISOString(), stage: c.kind }))
      } satisfies Prisma.InputJsonObject
    };
  }
  return {
    entries: [{ organizationId: due.organizationId, kind: due.noCampaign, initiativeId: null, dedupeKey: organizationDedupeKey(due.organizationId, due.noCampaign), sentAt: now }],
    templateKey: 'entity.noCampaign',
    payloadJson: { stage: due.noCampaign, forProfitSchool: due.forProfitSchool, documentsPending: due.documentsPending } satisfies Prisma.InputJsonObject
  };
}

async function writeReminder(db: Db, due: Due, now: Date): Promise<number[]> {
  return inTransaction(db, async (tx) => {
    // Con la fila de la entidad bloqueada, dos ejecuciones a la vez no se saltan el tope semanal.
    await lockOrganizationRow(tx, due.organizationId);
    const last = await tx.entityReminder.findFirst({ where: { organizationId: due.organizationId }, orderBy: { sentAt: 'desc' }, select: { sentAt: true } });
    if (!weeklyGapPassed(last?.sentAt ?? null, now)) return [];
    const signers = await tx.organizationMember.findMany({
      // Solo a correos confirmados (LSSI art. 21): un alta puede llevar el correo de otra persona, que nunca pidió nada a KORUM.
      where: { organizationId: due.organizationId, role: { in: [...SIGNER_ROLES] }, user: { gdprAnonymizedAt: null, isSuperadmin: false, entityRemindersOffAt: null, emailVerified: true } },
      select: { userId: true, user: { select: { email: true, locale: true } } }
    });
    // Sin nadie a quien escribir no se apunta nada: si alguien vuelve a activarlos, aún puede llegarle.
    if (signers.length === 0) return [];

    const { entries, templateKey, payloadJson } = reminderMessage(due, now);
    const { count } = await tx.entityReminder.createMany({ data: entries, skipDuplicates: true });
    if (count === 0) return [];

    const data = signers.map((signer) => ({
      idempotencyKey: `${templateKey}:${due.organizationId}:${madridIsoDate(now)}:${signer.userId}`,
      templateKey,
      locale: signer.user.locale,
      toAddress: signer.user.email,
      userId: signer.userId,
      organizationId: due.organizationId,
      payloadJson
    }));
    await tx.outboxMessage.createMany({ data, skipDuplicates: true });
    const queued = await tx.outboxMessage.findMany({ where: { idempotencyKey: { in: data.map((row) => row.idempotencyKey) }, status: 'PENDING' }, select: { id: true } });
    return queued.map((row) => row.id);
  });
}

export async function runEntityReminders(db: Db, now: Date, deadline?: number): Promise<ReminderRunResult> {
  const campaigns = await campaignsDue(db, now);
  const busy = new Set(campaigns.map((due) => due.organizationId));
  const due = [...campaigns, ...(await noCampaignDue(db, now)).filter((d) => !busy.has(d.organizationId))];
  const result: ReminderRunResult = { processed: 0, notified: 0, messageIds: [], hasMore: false };
  for (const item of due) {
    if (deadline !== undefined && Date.now() > deadline) {
      result.hasMore = true;
      break;
    }
    const ids = await writeReminder(db, item, now);
    result.processed += 1;
    if (ids.length > 0) result.notified += 1;
    result.messageIds.push(...ids);
  }
  return result;
}
