import { getFormatter, getTranslations } from 'next-intl/server';
import { planFollowUp, reopenDeadline } from '@/core/support/support-thread-rules';
import { toThread } from '@/repositories/support-thread.repository';
import { Icon } from '@/components/ui/icon';
import { ScrollToHash } from '@/components/ui/scroll-to-hash';
import { SupportThread, type FollowUpKind } from './support-thread';

export interface AccountTicket {
  ticketCode: string;
  topic: string;
  target: 'ORGANIZATION' | 'SUPERADMIN';
  subject: string;
  message: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  messages: Parameters<typeof toThread>[0];
  createdAt: Date;
  resolvedAt: Date | null;
  originLabel: string;
  organization?: { slug: string; archivedAt: Date | null } | null;
}

/** Qué puede hacer la persona con la conversación ahora mismo (lo vuelve a comprobar el servidor al enviar). */
function followUpOf(ticket: AccountTicket, now: Date): FollowUpKind {
  // Vaciada (plazo de conservación o cierre de la entidad) o de un centro que ya no está: nadie la lee.
  if (ticket.message === '' || (ticket.target === 'ORGANIZATION' && ticket.organization?.archivedAt)) return { kind: 'none' };
  const plan = planFollowUp({ topic: ticket.topic, status: ticket.status, resolvedAt: ticket.resolvedAt, senderMessages: ticket.messages.filter((row) => row.author === 'SENDER').length, purged: false, fromOrganization: false }, now);
  if (plan.ok) return plan.reopened ? { kind: 'reopen', until: reopenDeadline(ticket.resolvedAt!).toISOString() } : { kind: 'open' };
  return { kind: plan.reason === 'LIMIT_REACHED' ? 'limit' : 'closed' };
}

/**
 * «Mis consultas» (Sprint 3.9): las consultas de soporte de la persona con su estado en texto y su conversación (Sprint 5.24a): las respuestas del centro o de KORUM,
 * seguir escribiendo o reabrirla, y denunciar una respuesta del centro. Las solicitudes de rectificación aparecen además en «Mis solicitudes».
 */
export async function SupportTickets({ tickets, helpHref, now = new Date() }: { tickets: AccountTicket[]; helpHref: string | null; now?: Date }) {
  const [t, format] = await Promise.all([getTranslations('account.support'), getFormatter()]);

  return (
    <section id="support" aria-labelledby="support-title" className="korum-card flex scroll-mt-4 flex-col gap-3 p-5">
      <ScrollToHash targetId="support" />
      <h2 id="support-title" className="flex items-center gap-2 font-corp text-xl font-extrabold text-varsity-navy">
        <Icon name="message" className="text-amber-800" />
        {t('title')}
      </h2>
      {tickets.length === 0 ? (
        <p className="text-ink-soft" data-testid="support-empty">
          {t('empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-3" data-testid="support-list">
          {tickets.map((ticket) => (
            <li key={ticket.ticketCode} className="flex flex-col gap-1 rounded-2xl border-2 border-stone-200 bg-white p-4">
              <p className="flex flex-wrap items-center justify-between gap-2 font-extrabold text-varsity-navy">
                <span className="min-w-0 wrap-break-word">{`${ticket.ticketCode} · ${ticket.subject}`}</span>
                <span className="rounded-full border-2 border-stone-300 px-3 py-0.5 text-sm font-bold">{t(`status.${ticket.status}`)}</span>
              </p>
              <p className="text-sm text-ink-soft">
                {t('line', { topic: t(`topics.${ticket.topic}`), to: ticket.target === 'ORGANIZATION' ? ticket.originLabel : t('toKorum'), date: format.dateTime(ticket.createdAt, { dateStyle: 'medium', timeZone: 'Europe/Madrid' }) })}
              </p>
              {/* Una retirada cerrada solo dice «Resuelta», también si no se encontró la imagen: el resultado va en el email (N151). */}
              {ticket.topic === 'IMAGE_REMOVAL' && ticket.status === 'RESOLVED' ? <p className="text-sm text-ink-soft" data-testid="support-removal-outcome">{t('removalOutcome')}</p> : null}
              {ticket.message ? (
                <details className="mt-1">
                  <summary className="min-h-11 cursor-pointer py-2 font-bold text-varsity-navy">{t('viewMessage')}</summary>
                  <p className="whitespace-pre-line wrap-break-word rounded-xl border border-stone-200 bg-stone-50 p-3">{ticket.message}</p>
                </details>
              ) : null}
              <SupportThread ticketCode={ticket.ticketCode} to={ticket.target === 'ORGANIZATION' ? ticket.originLabel : t('toKorum')} target={ticket.target} messages={toThread(ticket.messages, { forSender: true })} followUp={followUpOf(ticket, now)} />
            </li>
          ))}
        </ul>
      )}
      {helpHref ? (
        <a href={helpHref} className="inline-flex min-h-11 items-center self-start font-bold text-varsity-navy underline">
          {t('help')}
        </a>
      ) : (
        <p className="text-sm text-ink-soft">{t('helpNone')}</p>
      )}
    </section>
  );
}
