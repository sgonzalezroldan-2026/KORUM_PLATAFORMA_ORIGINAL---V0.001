import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { PUBLISHED_INITIATIVE_WHERE } from '@/core/entity/referral-rules';
import type { Db } from '@/lib/db';
import { remindableOrganizationWhere } from '@/repositories/entity-standing';

/**
 * Lo que puede cambiar entre dejar un recordatorio en la bandeja y enviarlo (Sprint 5.25d): un envío que falla se reintenta al día siguiente. Justo antes de
 * enviar se mira otra vez la baja de la persona (LSSI art. 21), que la entidad siga pudiendo publicar y qué campañas siguen necesitando difusión, para que una
 * que ya llegó a su meta no arrastre a las demás del mismo email.
 */

export interface QueuedReminder {
  templateKey: string;
  userId: string | null;
  organizationId: string | null;
  toAddress: string;
}

interface PaceCampaign {
  initiativeId: number;
  raisedCents: number;
  goalCents: number;
}

/**
 * La persona se dio de baja, su correo ya no está confirmado (una supresión lo desconfirma) o el mensaje va a una dirección que ya no es la suya (la cambió
 * entre encolar y enviar): no se le invita a nada.
 */
async function optedOut(db: Db, { userId, toAddress }: QueuedReminder): Promise<boolean> {
  if (!userId) return false;
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, entityRemindersOffAt: true, emailVerified: true } });
  return !user || !user.emailVerified || user.email !== toAddress || user.entityRemindersOffAt !== null;
}

async function remindable(db: Db, organizationId: string | null, now: Date): Promise<boolean> {
  return organizationId !== null && (await db.organization.count({ where: { id: organizationId, ...remindableOrganizationWhere(now) } })) > 0;
}

async function openCampaigns(db: Db, campaigns: PaceCampaign[], now: Date): Promise<PaceCampaign[]> {
  const rows = await db.initiative.findMany({
    where: { id: { in: campaigns.map((c) => c.initiativeId) }, status: 'FUNDRAISING', closedEarlyAt: null, suspensions: { none: { liftedAt: null } } },
    select: { id: true, raisedCents: true, goalCents: true, closesAt: true }
  });
  const open = new Map(rows.filter((row) => row.raisedCents < row.goalCents && paymentsOpen(row.closesAt, now)).map((row) => [row.id, row]));
  return campaigns.flatMap((campaign) => {
    const row = open.get(campaign.initiativeId);
    return row ? [{ ...campaign, raisedCents: row.raisedCents, goalCents: row.goalCents }] : [];
  });
}

/** El contenido con el que sale el mensaje ahora, o `null` si ya no debe salir. Los demás mensajes pasan tal cual. */
export async function refreshReminder(db: Db, row: QueuedReminder, payload: unknown, now: Date): Promise<unknown> {
  const data = payload as Record<string, unknown>;
  if (row.templateKey === 'exemption.granted') {
    // El aviso de los cupos sale siempre; lo que se cae es la invitación a preparar la campaña.
    if (data['courseStart'] !== true) return payload;
    const invite = !(await optedOut(db, row)) && (await remindable(db, row.organizationId, now));
    return invite ? payload : { ...data, courseStart: false };
  }
  if (row.templateKey !== 'entity.campaignPace' && row.templateKey !== 'entity.noCampaign') return payload;
  if ((await optedOut(db, row)) || !(await remindable(db, row.organizationId, now))) return null;
  if (row.templateKey === 'entity.noCampaign') {
    const published = await db.initiative.count({ where: { organizationId: row.organizationId!, ...PUBLISHED_INITIATIVE_WHERE } });
    return published > 0 ? null : payload;
  }
  const campaigns = await openCampaigns(db, (data['campaigns'] ?? []) as PaceCampaign[], now);
  return campaigns.length === 0 ? null : { ...data, initiativeId: campaigns[0]!.initiativeId, campaigns };
}
