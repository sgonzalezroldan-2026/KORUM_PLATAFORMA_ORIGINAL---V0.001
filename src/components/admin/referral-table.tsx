'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { SortableTh } from '@/components/ui/sortable-th';
import { Link } from '@/i18n/navigation';
import type { SortAccessors } from '@/lib/sort-rows';
import { useSortableRows } from '@/lib/use-sortable-rows';
import type { ReferralRow } from '@/repositories/referral-admin.repository';

type Key = 'referrer' | 'referred' | 'source' | 'date';
const ACCESSORS: SortAccessors<ReferralRow, Key> = {
  referrer: (row) => row.referrerName,
  referred: (row) => row.referredName,
  source: (row) => row.source,
  date: (row) => row.createdAt
};
const DATE = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

/** Quién recomendó a quién (Sprint 5.25c): cada cabecera ordena de mayor a menor y al revés, y cada nombre lleva a su ficha. */
export function ReferralTable({ rows: source }: { rows: ReferralRow[] }) {
  const t = useTranslations('admin.referrals');
  const format = useFormatter();
  const { rows, sort, toggle } = useSortableRows<ReferralRow, Key>(source, ACCESSORS, { key: 'date', direction: 'desc' });

  if (source.length === 0) return <p className="text-ink-soft">{t('none')}</p>;
  const orgLink = (id: string, name: string) => (
    <Link href={`/admin/entidades/${id}`} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline">
      {name}
    </Link>
  );
  return (
    <div className="relative overflow-x-auto" tabIndex={0} role="region" aria-label={t('region')} data-testid="referral-list">
      <table className="w-full min-w-160 border-collapse text-start">
        <caption className="sr-only">{t('caption')}</caption>
        <thead>
          <tr className="border-b-2 border-varsity-navy/20">
            <SortableTh label={t('col.referrer')} sortKey="referrer" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.referred')} sortKey="referred" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.source')} sortKey="source" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.date')} sortKey="date" sort={sort} onToggle={toggle} />
          </tr>
        </thead>
        <tbody className="divide-y divide-patio-rule">
          {rows.map((row) => (
            <tr key={row.id}>
              <th scope="row" className="px-2 py-1 text-start">
                {orgLink(row.referrerId, row.referrerName)}
              </th>
              <td className="px-2 py-1">{orgLink(row.referredId, row.referredName)}</td>
              <td className="px-2 py-1">{t(`source.${row.source}`)}</td>
              <td className="px-2 py-1">{format.dateTime(new Date(row.createdAt), DATE)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
