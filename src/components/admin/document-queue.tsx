import { useFormatter, useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';

export interface DocumentQueueItem {
  id: string;
  name: string;
  /** Cuándo envió los documentos (ISO) o `null` si no consta. */
  submittedAt: string | null;
  /** Lleva más de 48 h esperando. */
  late: boolean;
}

/** La cola de documentos por revisar (Sprint 5.25d, R-30): lo que antes llegó, primero, cada una con su enlace a la ficha donde se revisa. */
export function DocumentQueue({ items, total }: { items: DocumentQueueItem[]; total: number }) {
  const t = useTranslations('admin.documentQueue');
  const format = useFormatter();
  if (items.length === 0) return <p className="text-ink-soft" data-testid="document-queue-empty">{t('none')}</p>;
  return (
    <>
      <ul className="flex flex-col gap-2" data-testid="document-queue">
        {items.map((item) => (
          <li key={item.id} className={`mobile-stack flex flex-col gap-2 rounded-xl border-2 p-3 md:flex-row md:items-center md:justify-between ${item.late ? 'border-red-700 bg-red-50 text-red-950' : 'border-varsity-navy/15 bg-white text-varsity-navy'}`}>
            <span className="flex min-w-0 flex-col">
              <span className="font-bold">{item.name}</span>
              <span className="text-sm">
                {item.submittedAt ? t('since', { date: format.dateTime(new Date(item.submittedAt), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' }) }) : t('sinceUnknown')}
                {item.late ? ` ${t('late')}` : ''}
              </span>
            </span>
            <Link href={`/admin/entidades/${item.id}`} className="inline-flex min-h-11 shrink-0 items-center rounded-full border-2 border-varsity-navy px-4 font-semibold text-varsity-navy hover:bg-varsity-navy/5">
              {t('review')}
              <span className="sr-only">{`: ${item.name}`}</span>
            </Link>
          </li>
        ))}
      </ul>
      {total > items.length ? (
        <p className="text-sm text-ink-soft">
          {t('more', { count: total - items.length })}{' '}
          <Link href="/admin/entidades" className="inline-flex min-h-11 items-center font-bold underline">
            {t('all')}
          </Link>
        </p>
      ) : null}
    </>
  );
}
