import { useTranslations } from 'next-intl';
import type { Locale } from '@/i18n/routing';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { Org360View } from '@/services/admin/org-360-data';

/**
 * Emails directos de KORUM a la entidad de los últimos 12 meses (`L-054`): asunto, fecha, a cuántas personas salió y, al desplegarlo, el texto tal como se envió. Pasados
 * los 12 meses la purga semanal borra el texto y solo queda en la auditoría que se envió.
 */
export function OrgDirectMessages({ messages, locale }: { messages: Org360View['directMessages']; locale: Locale }) {
  const t = useTranslations('admin.org360.directEmail.history');
  const date = new Intl.DateTimeFormat(locale, MADRID_DATE_TIME);
  return (
    <section aria-labelledby="direct-history-title" className="flex flex-col gap-2 border-t-2 border-varsity-navy/10 pt-4" data-testid="direct-history">
      <h3 id="direct-history-title" className="font-corp text-base font-extrabold text-varsity-navy">
        {t('title')}
      </h3>
      <p className="text-sm text-ink-soft">{t('retention')}</p>
      {messages.length === 0 ? (
        <p className="text-sm text-ink-soft">{t('empty')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {messages.map((row) => (
            <li key={row.id} className="rounded-xl border-2 border-varsity-navy/15 bg-white">
              <details>
                <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                  <span className="wrap-anywhere font-bold text-varsity-navy">{row.subject}</span>
                  <span className="text-sm text-ink-soft">{t('meta', { date: date.format(new Date(row.sentAt)), count: row.recipients })}</span>
                </summary>
                <p className="wrap-anywhere whitespace-pre-line border-t border-varsity-navy/10 px-3 py-2 text-sm text-ink">{row.message}</p>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
