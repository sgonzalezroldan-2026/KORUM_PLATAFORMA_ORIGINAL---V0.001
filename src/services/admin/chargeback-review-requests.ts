import { citesCase, requestInTime, reviewRequestDeadline, reviewRequestWindowEnd } from '@/core/finance/chargeback-case-review-rules';
import type { Db } from '@/lib/db';

/**
 * Los mensajes del buzón prioritario con los que una entidad pide volver a revisar un contracargo cerrado (Sprint 5.20c3d, decisión 226): escritos por ella a
 * KORUM, que citan la referencia del caso y llegaron dentro de los 15 días naturales desde el cierre. La consola elige uno al revisar y la base comprueba lo
 * mismo al guardarlo. Un mensaje puede pedir la revisión de varios casos.
 */

export interface ReviewRequestView {
  id: number;
  ticketCode: string;
  subject: string;
  sentAt: string;
  attachments: number;
}

/** Hasta cuántos mensajes por caso enseña la consola (los más recientes). */
export const REVIEW_REQUESTS_PER_CASE = 10;

export async function reviewRequestsOf(
  db: Db,
  cases: ReadonlyArray<{ id: number; organizationId: string; resolvedAt: Date | null }>
): Promise<{ requests: Map<number, ReviewRequestView[]>; deadlines: Map<number, string> }> {
  const requests = new Map<number, ReviewRequestView[]>();
  const deadlines = new Map<number, string>();
  const closed = cases.filter((row): row is { id: number; organizationId: string; resolvedAt: Date } => row.resolvedAt !== null);
  for (const row of closed) deadlines.set(row.id, reviewRequestDeadline(row.resolvedAt));
  if (closed.length === 0) return { requests, deadlines };
  // Solo los mensajes dentro de alguna de las ventanas de los casos (del cierre más antiguo al final de la más tardía): un caso antiguo no trae todo el buzón.
  const since = new Date(Math.min(...closed.map((row) => row.resolvedAt.getTime())));
  const until = new Date(Math.max(...closed.map((row) => reviewRequestWindowEnd(row.resolvedAt)?.getTime() ?? row.resolvedAt.getTime())));
  const tickets = await db.supportTicket.findMany({
    where: {
      organizationId: { in: [...new Set(closed.map((row) => row.organizationId))] },
      fromOrganization: true,
      target: 'SUPERADMIN',
      createdAt: { gte: since, lt: until },
      OR: [{ subject: { contains: 'CB-', mode: 'insensitive' } }, { message: { contains: 'CB-', mode: 'insensitive' } }]
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, ticketCode: true, organizationId: true, subject: true, message: true, createdAt: true, _count: { select: { attachments: true } } }
  });
  for (const row of closed) {
    const own = tickets
      .filter((ticket) => ticket.organizationId === row.organizationId && citesCase(`${ticket.subject}\n${ticket.message}`, row.id) && requestInTime(row.resolvedAt, ticket.createdAt))
      .slice(0, REVIEW_REQUESTS_PER_CASE)
      .map((ticket) => ({ id: ticket.id, ticketCode: ticket.ticketCode, subject: ticket.subject, sentAt: ticket.createdAt.toISOString(), attachments: ticket._count.attachments }));
    requests.set(row.id, own);
  }
  return { requests, deadlines };
}
