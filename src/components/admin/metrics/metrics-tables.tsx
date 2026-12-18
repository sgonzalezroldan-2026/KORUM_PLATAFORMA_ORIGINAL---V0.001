'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { SortableTh } from '@/components/ui/sortable-th';
import { formatBps } from '@/core/finance/money';
import type { CampaignRatingName } from '@/core/measure/funnel-rules';
import { Link } from '@/i18n/navigation';
import type { SortAccessors } from '@/lib/sort-rows';
import { useSortableRows } from '@/lib/use-sortable-rows';

/**
 * Las cuatro tablas ordenables de la pantalla «Medición» (Sprint 5.26; Regla 03 §9): la activación de la aportación voluntaria por entidad, las respuestas de
 * «¿Cómo ha ido?» por entidad y las dos listas de atención (R-34). Sin ninguna persona: solo entidades y campañas. Cada una se ordena pulsando su cabecera.
 */

const SCROLL = 'overflow-x-auto rounded-xl border-2 border-varsity-navy/15';
const CELL = 'px-2 py-1 align-top tabular-nums';
const BPS_LOCALES = ['es', 'ca', 'en'] as const;
type BpsLocale = (typeof BPS_LOCALES)[number];
const bpsLocale = (locale: string): BpsLocale => BPS_LOCALES.find((candidate) => candidate === locale) ?? 'es';

function TableShell({ label, children, testId }: { label: string; children: React.ReactNode; testId: string }) {
  return (
    <div className={SCROLL} role="region" aria-label={label} tabIndex={0} data-testid={testId}>
      <table className="w-full min-w-[34rem] border-collapse text-sm">{children}</table>
    </div>
  );
}

function Empty({ text, testId }: { text: string; testId: string }) {
  return (
    <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid={testId}>
      {text}
    </p>
  );
}

export interface ActivationTableRow {
  organizationId: string;
  name: string;
  donations: number;
  withGuarantee: number;
  bps: number | null;
}
type ActivationKey = 'name' | 'donations' | 'withGuarantee' | 'bps';
const ACTIVATION_ACCESS: SortAccessors<ActivationTableRow, ActivationKey> = { name: (r) => r.name, donations: (r) => r.donations, withGuarantee: (r) => r.withGuarantee, bps: (r) => r.bps };

export function ActivationTable({ rows, locale }: { rows: ActivationTableRow[]; locale: string }) {
  const t = useTranslations('admin.metrics.activation.table');
  const sorted = useSortableRows<ActivationTableRow, ActivationKey>(rows, ACTIVATION_ACCESS, { key: 'donations', direction: 'desc' });
  if (rows.length === 0) return <Empty text={t('empty')} testId="metrics-activation-empty" />;
  return (
    <TableShell label={t('label')} testId="metrics-activation-table">
      <thead className="bg-slate-50">
        <tr>
          <SortableTh label={t('entity')} sortKey="name" sort={sorted.sort} onToggle={sorted.toggle} />
          <SortableTh label={t('donations')} sortKey="donations" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
          <SortableTh label={t('withGuarantee')} sortKey="withGuarantee" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
          <SortableTh label={t('rate')} sortKey="bps" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
        </tr>
      </thead>
      <tbody>
        {sorted.rows.map((row) => (
          <tr key={row.organizationId} className="border-t border-varsity-navy/10">
            <th scope="row" className="px-2 py-1 text-start font-semibold">
              {row.name}
            </th>
            <td className={`${CELL} text-end`}>{row.donations}</td>
            <td className={`${CELL} text-end`}>{row.withGuarantee}</td>
            <td className={`${CELL} text-end`}>{row.bps === null ? t('none') : formatBps(row.bps, bpsLocale(locale))}</td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

export interface FeedbackTableRow {
  organizationId: string;
  name: string;
  total: number;
  ratings: Record<CampaignRatingName, number>;
}
type FeedbackKey = 'name' | 'total' | CampaignRatingName;
const FEEDBACK_ACCESS: SortAccessors<FeedbackTableRow, FeedbackKey> = {
  name: (r) => r.name,
  total: (r) => r.total,
  VERY_GOOD: (r) => r.ratings.VERY_GOOD,
  GOOD: (r) => r.ratings.GOOD,
  OK: (r) => r.ratings.OK,
  BAD: (r) => r.ratings.BAD
};
const FEEDBACK_COLUMNS = ['VERY_GOOD', 'GOOD', 'OK', 'BAD'] as const;

export function FeedbackTable({ rows }: { rows: FeedbackTableRow[] }) {
  const t = useTranslations('admin.metrics.feedback.table');
  const sorted = useSortableRows<FeedbackTableRow, FeedbackKey>(rows, FEEDBACK_ACCESS, { key: 'total', direction: 'desc' });
  if (rows.length === 0) return <Empty text={t('empty')} testId="metrics-feedback-empty" />;
  return (
    <TableShell label={t('label')} testId="metrics-feedback-table">
      <thead className="bg-slate-50">
        <tr>
          <SortableTh label={t('entity')} sortKey="name" sort={sorted.sort} onToggle={sorted.toggle} />
          <SortableTh label={t('total')} sortKey="total" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
          {FEEDBACK_COLUMNS.map((rating) => (
            <SortableTh key={rating} label={t(`ratings.${rating}`)} sortKey={rating} sort={sorted.sort} onToggle={sorted.toggle} align="end" />
          ))}
        </tr>
      </thead>
      <tbody>
        {sorted.rows.map((row) => (
          <tr key={row.organizationId} className="border-t border-varsity-navy/10">
            <th scope="row" className="px-2 py-1 text-start font-semibold">
              {row.name}
            </th>
            <td className={`${CELL} text-end`}>{row.total}</td>
            {FEEDBACK_COLUMNS.map((rating) => (
              <td key={rating} className={`${CELL} text-end`}>
                {row.ratings[rating]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

export interface InactiveTableRow {
  organizationId: string;
  name: string;
  slug: string;
  /** ISO 8601 o `null` si nunca publicó ni cobró. */
  lastActivityAt: string | null;
  daysSince: number;
}
type InactiveKey = 'name' | 'last' | 'daysSince';
const INACTIVE_ACCESS: SortAccessors<InactiveTableRow, InactiveKey> = { name: (r) => r.name, last: (r) => r.lastActivityAt ?? '', daysSince: (r) => r.daysSince };

export function InactiveTable({ rows }: { rows: InactiveTableRow[] }) {
  const t = useTranslations('admin.metrics.attention.inactive');
  const format = useFormatter();
  const sorted = useSortableRows<InactiveTableRow, InactiveKey>(rows, INACTIVE_ACCESS, { key: 'daysSince', direction: 'desc' });
  if (rows.length === 0) return <Empty text={t('empty')} testId="metrics-inactive-empty" />;
  return (
    <TableShell label={t('label')} testId="metrics-inactive-table">
      <thead className="bg-slate-50">
        <tr>
          <SortableTh label={t('entity')} sortKey="name" sort={sorted.sort} onToggle={sorted.toggle} />
          <SortableTh label={t('last')} sortKey="last" sort={sorted.sort} onToggle={sorted.toggle} />
          <SortableTh label={t('days')} sortKey="daysSince" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
        </tr>
      </thead>
      <tbody>
        {sorted.rows.map((row) => (
          <tr key={row.organizationId} className="border-t border-varsity-navy/10">
            <th scope="row" className="px-2 py-1 text-start font-semibold">
              <Link href={`/admin/entidades/${row.organizationId}`} className="inline-flex min-h-11 items-center text-varsity-navy underline">
                {row.name}
              </Link>
            </th>
            <td className={CELL}>{row.lastActivityAt ? format.dateTime(new Date(row.lastActivityAt), { dateStyle: 'medium', timeZone: 'Europe/Madrid' }) : t('never')}</td>
            <td className={`${CELL} text-end`}>{row.daysSince}</td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

export interface SlowTableRow {
  initiativeId: number;
  title: string;
  organizationId: string;
  organizationName: string;
  stage: 'CAMPAIGN_CLOSING' | 'CAMPAIGN_MIDPOINT';
  raisedBps: number;
  contributions: number;
  daysLeft: number;
}
type SlowKey = 'title' | 'entity' | 'raised' | 'contributions' | 'daysLeft' | 'why';
const SLOW_ACCESS: SortAccessors<SlowTableRow, SlowKey> = {
  title: (r) => r.title,
  entity: (r) => r.organizationName,
  raised: (r) => r.raisedBps,
  contributions: (r) => r.contributions,
  daysLeft: (r) => r.daysLeft,
  why: (r) => r.stage
};

export function SlowTable({ rows, locale }: { rows: SlowTableRow[]; locale: string }) {
  const t = useTranslations('admin.metrics.attention.slow');
  const sorted = useSortableRows<SlowTableRow, SlowKey>(rows, SLOW_ACCESS, { key: 'daysLeft', direction: 'asc' });
  if (rows.length === 0) return <Empty text={t('empty')} testId="metrics-slow-empty" />;
  return (
    <TableShell label={t('label')} testId="metrics-slow-table">
      <thead className="bg-slate-50">
        <tr>
          <SortableTh label={t('campaign')} sortKey="title" sort={sorted.sort} onToggle={sorted.toggle} />
          <SortableTh label={t('entity')} sortKey="entity" sort={sorted.sort} onToggle={sorted.toggle} />
          <SortableTh label={t('raised')} sortKey="raised" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
          <SortableTh label={t('contributions')} sortKey="contributions" sort={sorted.sort} onToggle={sorted.toggle} align="end" columnName={t('contributionsName')} />
          <SortableTh label={t('daysLeft')} sortKey="daysLeft" sort={sorted.sort} onToggle={sorted.toggle} align="end" />
          <SortableTh label={t('why')} sortKey="why" sort={sorted.sort} onToggle={sorted.toggle} />
        </tr>
      </thead>
      <tbody>
        {sorted.rows.map((row) => (
          <tr key={row.initiativeId} className="border-t border-varsity-navy/10">
            <th scope="row" className="px-2 py-1 text-start font-semibold">
              {row.title}
            </th>
            <td className="px-2 py-1 align-top">{row.organizationName}</td>
            <td className={`${CELL} text-end`}>{formatBps(row.raisedBps, bpsLocale(locale))}</td>
            <td className={`${CELL} text-end`}>{row.contributions}</td>
            <td className={`${CELL} text-end`}>{row.daysLeft}</td>
            <td className="px-2 py-1 align-top">{t(`stage.${row.stage}`)}</td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}
