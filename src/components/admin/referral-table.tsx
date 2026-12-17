'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { formatCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { SortableTh } from '@/components/ui/sortable-th';
import { Link } from '@/i18n/navigation';
import type { SortAccessors } from '@/lib/sort-rows';
import { useSortableRows } from '@/lib/use-sortable-rows';
import type { ReferralRow } from '@/repositories/referral-admin.repository';
import { ReferralRewardBadge } from './referral-rewards-admin';

type Key = 'referrer' | 'referred' | 'source' | 'date' | 'reward' | 'granted' | 'used' | 'available';
const ACCESSORS: SortAccessors<ReferralRow, Key> = {
  referrer: (row) => row.referrerName,
  referred: (row) => row.referredName,
  source: (row) => row.source,
  date: (row) => row.createdAt,
  reward: (row) => row.reward.state,
  granted: (row) => row.reward.grantedCents,
  used: (row) => row.reward.usedCents,
  available: (row) => row.reward.availableCents
};
const DATE = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

/**
 * Quién recomendó a quién (Sprint 5.25c), con su exención por recomendación (Sprint 5.25e): estado y, si se concedió, lo concedido, lo usado y lo disponible. Cada
 * cabecera ordena de mayor a menor y al revés, y cada nombre lleva a su ficha (en la de la que recomendó se cambia o se anula).
 */
export function ReferralTable({ rows: source }: { rows: ReferralRow[] }) {
  const t = useTranslations('admin.referrals');
  const format = useFormatter();
  const current = useLocale();
  const money = (cents: number) => formatCents(cents, isLocale(current) ? current : 'es');
  const { rows, sort, toggle } = useSortableRows<ReferralRow, Key>(source, ACCESSORS, { key: 'date', direction: 'desc' });

  if (source.length === 0) return <p className="text-ink-soft">{t('none')}</p>;
  const orgLink = (id: string, name: string) => (
    <Link href={`/admin/entidades/${id}`} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline">
      {name}
    </Link>
  );
  return (
    <div className="relative overflow-x-auto" tabIndex={0} role="region" aria-label={t('region')} data-testid="referral-list">
      <table className="w-full min-w-240 border-collapse text-start">
        <caption className="sr-only">{t('caption')}</caption>
        <thead>
          <tr className="border-b-2 border-varsity-navy/20">
            <SortableTh label={t('col.referrer')} sortKey="referrer" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.referred')} sortKey="referred" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.source')} sortKey="source" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.date')} sortKey="date" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.reward')} sortKey="reward" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.granted')} sortKey="granted" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.used')} sortKey="used" sort={sort} onToggle={toggle} />
            <SortableTh label={t('col.available')} sortKey="available" sort={sort} onToggle={toggle} />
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
              <td className="px-2 py-1">
                <ReferralRewardBadge reward={row.reward} />
              </td>
              <td className="px-2 py-1 text-end font-corp tabular-nums">{money(row.reward.grantedCents)}</td>
              <td className="px-2 py-1 text-end font-corp tabular-nums">{money(row.reward.usedCents)}</td>
              <td className="px-2 py-1 text-end font-corp tabular-nums">{money(row.reward.availableCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
