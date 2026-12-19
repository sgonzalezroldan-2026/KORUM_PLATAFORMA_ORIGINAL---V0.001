'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { CurrencyText } from '@/components/ui/currency-text';
import { EmptyState } from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { Link } from '@/i18n/navigation';
import { initiativePath } from '@/lib/seo/portal-routes';
import type { AccountOverview } from '@/repositories/account.repository';

/**
 * Historial de *Mi cuenta*: aportaciones y compras, y entradas (Sprint 3.7). Cada fila dice en texto su estado (nunca solo con color).
 * El enlace de cada pase lleva la firma **de vista** (`signPassView`), la misma que el email y la pantalla del pago: nunca la del QR de la puerta.
 */

/** El año de cada fila en la hora de España. */
const YEAR_FORMAT = new Intl.DateTimeFormat('en-GB', { year: 'numeric', timeZone: 'Europe/Madrid' });
const yearOf = (date: Date) => YEAR_FORMAT.format(date);

const sectionClass = 'korum-trust-vault flex scroll-mt-4 flex-col gap-4 p-5';
const headingClass = 'flex items-center gap-2 font-corp text-xl font-extrabold text-varsity-navy';
const DATE = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

export function AccountContributions({ contributions, limit }: { contributions: AccountOverview['contributions']; limit?: number }) {
  const t = useTranslations('account.contributions');
  const format = useFormatter();
  const [year, setYear] = useState('');
  const years = [...new Set(contributions.map((row) => yearOf(row.createdAt)))].sort().reverse();
  const rows = year === '' ? contributions : contributions.filter((row) => yearOf(row.createdAt) === year);

  return (
    <section id="contributions" aria-labelledby="contributions-title" className={sectionClass}>
      <h2 id="contributions-title" className={headingClass}>
        <Icon name="heart" className="text-amber-800" />
        {t('title')}
      </h2>
      {contributions.length === 0 ? (
        <EmptyState icon="💛" title={t('emptyTitle')} description={t('emptyText')} action={<Link href="/" className="tactile-btn">{t('emptyAction')}</Link>} headingLevel={3} />
      ) : (
        <>
        {years.length > 1 ? (
          <label className="flex flex-wrap items-center gap-2 font-bold text-varsity-navy">
            {t('yearLabel')}
            <select value={year} onChange={(event) => setYear(event.target.value)} className="min-h-11 rounded-[var(--radius-control)] border-[1.5px] border-varsity-navy bg-white px-3 font-semibold">
              <option value="">{t('allYears')}</option>
              {years.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {limit !== undefined && contributions.length >= limit ? <p className="text-sm text-ink-soft">{t('capped', { count: limit })}</p> : null}
        <ul className="flex flex-col divide-y divide-varsity-navy/10">
          {rows.map((row) => (
            <li key={row.id} className="mobile-stack grid gap-2 py-3 md:grid-cols-[1fr_auto] md:items-center">
              <div className="min-w-0">
                <Link href={initiativePath(row.organization.slug, row.initiative.id)} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4 hover:text-varsity-emerald">
                  {row.initiative.title}
                </Link>
                <p className="text-sm text-ink-soft">
                  {t('line', { organization: row.organization.name, date: format.dateTime(row.createdAt, DATE), type: t(`type.${contributionKind(row)}`) })}
                </p>
                {row.guaranteeContributionCents > 0 ? <p className="text-sm text-ink-soft">{t('includesGuarantee')}</p> : null}
              </div>
              <div className="flex flex-wrap items-center gap-3 md:justify-end">
                <CurrencyText cents={row.totalChargedCents} className="text-lg font-extrabold text-varsity-navy" />
                <span className="rounded-full bg-varsity-sand px-3 py-1 text-sm font-bold text-varsity-navy" data-status={row.status}>
                  {t(`status.${row.status}`)}
                </span>
              </div>
            </li>
          ))}
        </ul>
        </>
      )}
    </section>
  );
}

/** Cómo se nombra cada fila: una compra de vales y una aportación «sin producto» no son «entradas» (Sprint 5.14b). */
function contributionKind(row: AccountOverview['contributions'][number]): 'DONATION' | 'TICKET' | 'VOUCHER' | 'NO_PRODUCT' {
  if (row.voucherNoProduct) return 'NO_PRODUCT';
  if (row.type === 'TICKET' && row.initiative.ticketSubtype === 'VOUCHER') return 'VOUCHER';
  return row.type === 'TICKET' ? 'TICKET' : 'DONATION';
}

type PassRow = AccountOverview['passes'][number] & { href: string };

export function AccountPasses({ passes }: { passes: PassRow[] }) {
  const t = useTranslations('account.passes');
  const format = useFormatter();

  return (
    <section id="passes" aria-labelledby="passes-title" className={sectionClass}>
      <h2 id="passes-title" className={headingClass}>
        <Icon name="ticket" className="text-amber-800" />
        {t('title')}
      </h2>
      {passes.length === 0 ? (
        <EmptyState icon="🎟️" title={t('emptyTitle')} description={t('emptyText')} headingLevel={3} />
      ) : (
        <ul className="mobile-stack grid gap-4 md:grid-cols-2">
          {passes.map((pass) => (
            <li key={pass.uuid} className="flex flex-col gap-2 overflow-hidden rounded-[var(--radius-control)] border border-varsity-line border-t-4 border-t-varsity-navy bg-white p-4" data-pass-kind={pass.subtype}>
              <p className="font-bold text-varsity-navy">{pass.initiative.title}</p>
              {pass.subtype === 'VOUCHER' ? (
                <>
                  <p className="text-sm text-ink-soft">
                    {pass.initiative.voucherValidUntil
                      ? t('voucherWhere', { organization: pass.initiative.organization.name, date: format.dateTime(pass.initiative.voucherValidUntil, DATE) })
                      : pass.initiative.organization.name}
                  </p>
                  <p className="text-sm font-semibold text-varsity-navy">{t('voucherBalance', { balance: Math.max(0, pass.quantity - pass.checkedInCount), total: pass.quantity })}</p>
                </>
              ) : (
                <>
                  <p className="text-sm text-ink-soft">{t('where', { organization: pass.initiative.organization.name, date: format.dateTime(pass.initiative.closesAt, DATE) })}</p>
                  {pass.initiative.ticketVenue ? <p className="text-sm text-ink-soft">{pass.initiative.ticketVenue}</p> : null}
                  <p className="text-sm font-semibold text-varsity-navy">
                    {t('quantity', { count: pass.quantity })}
                  </p>
                </>
              )}
              <p className="font-mono text-sm text-ink-soft">{t('serial', { serial: pass.serialCode })}</p>
              {pass.revokedAt ? (
                <p className="rounded-[var(--radius-control)] bg-red-50 px-3 py-2 text-sm font-bold text-red-900">{t(pass.subtype === 'VOUCHER' ? 'revokedVouchers' : 'revoked')}</p>
              ) : (
                <Link href={pass.href} className="korum-btn-navy gap-2">
                  <Icon name={pass.subtype === 'VOUCHER' ? 'receipt' : 'qr'} />
                  {t(pass.subtype === 'VOUCHER' ? 'viewVouchers' : 'viewEvent')}
                  {/* El nombre accesible empieza por el texto visible (WCAG 2.5.3) y añade de qué evento es: hay un botón igual por entrada. */}
                  {' '}
                  <span className="sr-only">{`· ${pass.initiative.title}`}</span>
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
