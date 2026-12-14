import { debtReference } from '@/core/finance/entity-debt-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { DEBT_AGREEMENT_REFERENCE, type InboxStatus } from '@/core/support/support-inbox-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { threadSelect, toThread, type ThreadMessage } from './support-thread.repository';
import { authorizeTenant, type SessionActor } from './tenant-guard';

/**
 * Datos de la pantalla de soporte del centro (Sprint 4.4c): las consultas que las familias dirigen a **su** entidad y las que la propia entidad ha
 * escrito a KORUM. Autoriza primero (`DIRECTOR` o `COSIGNER` de esa entidad; el Super-Admin entra con registro y sin poder contestar) y solo lee filas
 * de esa entidad. **Nunca deja salir `senderEmail`**: quien contesta no ve quién escribe (solo se usa aquí para saber si esa persona tiene cuenta a la que avisar). Una consulta de una familia a KORUM (`target =
 * SUPERADMIN`) guarda también el `organizationId` del centro pero no es suya, y las de la entidad (`fromOrganization`) van a su pestaña aparte.
 */

export interface InboxTicket {
  ticketCode: string;
  topic: string;
  subject: string;
  message: string;
  status: InboxStatus;
  messages: ThreadMessage[];
  /** Falso si quien escribió no tiene cuenta a la que avisar (N151). */
  canNotify: boolean;
  createdAt: string;
  resolvedAt: string | null;
  reopenedAt: string | null;
}

export interface SupportInboxView {
  /** Consultas de las familias a este centro: primero las que esperan (abiertas y en curso, las más antiguas arriba) y luego las resueltas. */
  families: { waiting: InboxTicket[]; resolved: InboxTicket[]; waitingCount: number };
  /** Lo que la entidad ha escrito a KORUM, lo más reciente primero. */
  sent: InboxTicket[];
  /** La deuda de esta entidad sobre la que se pide un acuerdo (`?acuerdo=DE-n`, Sprint 5.20c2), o `null` si no es suya o no existe. */
  agreementReference: string | null;
}

/** Tope de consultas por lista: una entidad con muchas ve las primeras y las resueltas más recientes. */
const WAITING_LIMIT = 50;
const RESOLVED_LIMIT = 20;
const SENT_LIMIT = 20;

const TICKET_SELECT = { ticketCode: true, topic: true, subject: true, message: true, status: true, messages: threadSelect, createdAt: true, resolvedAt: true, reopenedAt: true } as const;

type TicketRow = { ticketCode: string; topic: string; subject: string; message: string; status: InboxStatus; messages: Parameters<typeof toThread>[0]; createdAt: Date; resolvedAt: Date | null; reopenedAt: Date | null };

function toView(row: TicketRow, unreachable: ReadonlySet<string>): InboxTicket {
  // Quien contesta lee también lo que KORUM haya ocultado (es lo que escribió él), marcado como oculto.
  return { ...row, canNotify: !unreachable.has(row.ticketCode), messages: toThread(row.messages, { forSender: false }), createdAt: row.createdAt.toISOString(), resolvedAt: row.resolvedAt?.toISOString() ?? null, reopenedAt: row.reopenedAt?.toISOString() ?? null };
}

/**
 * Cuántas consultas de las familias esperan respuesta, para el contador del menú «Soporte» (como el de «Aprobaciones»). Mismo permiso que la bandeja; el
 * Super-Admin no contesta por la entidad: sin contador y sin una fila de auditoría más en cada página del panel que abre.
 */
export async function countWaitingFamilyTickets(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<number> {
  if (actor.kind === 'user' && actor.isSuperadmin) return 0;
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'support.inbox_count', targetType: 'SupportTicket' });
  return db.supportTicket.count({ where: { organizationId, target: 'ORGANIZATION', fromOrganization: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } });
}

/**
 * Las consultas de familias de esta lista cuya autora no tiene cuenta a la que avisar (nunca la tuvo o la suprimió): no recibirá emails ni puede reabrirlas (N151).
 */
async function codesWithoutAccount(db: KorumPrismaClient, organizationId: string, ticketCodes: string[]): Promise<Set<string>> {
  if (ticketCodes.length === 0) return new Set();
  const rows = await db.supportTicket.findMany({ where: { organizationId, ticketCode: { in: ticketCodes } }, select: { ticketCode: true, senderEmail: true } });
  const emails = rows.flatMap((row) => (row.senderEmail ? [row.senderEmail] : []));
  const accounts = emails.length === 0 ? [] : await db.user.findMany({ where: { email: { in: emails }, gdprAnonymizedAt: null }, select: { email: true } });
  const reachable = new Set(accounts.map((account) => account.email));
  return new Set(rows.filter((row) => !row.senderEmail || !reachable.has(row.senderEmail)).map((row) => row.ticketCode));
}

export async function loadSupportInbox(db: KorumPrismaClient, actor: SessionActor, organizationId: string, options: { agreement?: string } = {}): Promise<SupportInboxView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'support.inbox_read', targetType: 'SupportTicket' });
  const own = { organizationId, target: 'ORGANIZATION', fromOrganization: false } as const;
  // Solo una deuda de esta misma entidad prepara el mensaje; la referencia de otra se ignora igual que una inexistente.
  const agreementId = options.agreement !== undefined && DEBT_AGREEMENT_REFERENCE.test(options.agreement) ? Number(options.agreement.slice(3)) : null;
  const [waiting, resolved, waitingCount, sent, agreementDebt] = await Promise.all([
    db.supportTicket.findMany({ where: { ...own, status: { in: ['OPEN', 'IN_PROGRESS'] } }, orderBy: { id: 'asc' }, take: WAITING_LIMIT, select: TICKET_SELECT }),
    db.supportTicket.findMany({ where: { ...own, status: 'RESOLVED' }, orderBy: { resolvedAt: 'desc' }, take: RESOLVED_LIMIT, select: TICKET_SELECT }),
    db.supportTicket.count({ where: { ...own, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
    db.supportTicket.findMany({ where: { organizationId, fromOrganization: true }, orderBy: { id: 'desc' }, take: SENT_LIMIT, select: TICKET_SELECT }),
    agreementId !== null && Number.isSafeInteger(agreementId) && agreementId <= 2_147_483_647 ? db.entityDebt.findFirst({ where: { id: agreementId, organizationId }, select: { id: true } }) : null
  ]);
  const unreachable = await codesWithoutAccount(db, organizationId, [...waiting, ...resolved].map((row) => row.ticketCode));
  const view = (row: TicketRow) => toView(row, unreachable);
  return { families: { waiting: waiting.map(view), resolved: resolved.map(view), waitingCount }, sent: sent.map(view), agreementReference: agreementDebt ? debtReference(agreementDebt.id) : null };
}
