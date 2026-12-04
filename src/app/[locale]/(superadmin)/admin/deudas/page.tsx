import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Block } from '@/components/admin/entity-action';
import { EntityDebts } from '@/components/admin/entity-debts';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatBps, formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requireSuperadminAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { getConsoleDebts } from '@/repositories/console.repository';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'admin.debts' });
  return { title: t('metaTitle') };
}

/**
 * Deudas de las entidades con KORUM (Sprint 5.20c, decisiones 190 a 194): arriba, las cifras (lo que se debe, cuántas han vencido, cuántas bloquean publicar y
 * cuántas se cobran enteras) y los umbrales del motor de reglas; después, las vivas, de la más antigua a la más nueva, cada una con lo que se puede hacer con
 * ella; debajo, las saldadas de los últimos 90 días. Abrirla queda en la auditoría; cambiar una deuda pide el segundo factor reciente.
 */
export default async function AdminDebtsPage({ params }: { params: Promise<{ locale: Locale }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { actor } = await requireSuperadminAccess(locale);
  const [view, t] = await Promise.all([getConsoleDebts(getPrisma(), actor), getTranslations({ locale, namespace: 'admin.debts' })]);
  const rules = view.rules;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <div className="flex flex-col gap-2">
        <Link href="/admin" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline">
          {t('back')}
        </Link>
        <h1 id="debts-title" tabIndex={-1} className="font-corp text-3xl font-extrabold text-varsity-navy outline-offset-4">
          {t('title')}
        </h1>
        <p className="text-ink-soft">{t('intro')}</p>
      </div>

      <dl className="mobile-stack grid gap-4 md:grid-cols-4">
        <div className="korum-trust-vault p-5">
          <dt className="font-semibold text-ink-soft">{t('totals.outstanding')}</dt>
          <dd className="font-corp text-3xl font-extrabold text-varsity-navy" data-testid="debts-outstanding">
            <CurrencyText cents={view.outstandingCents} />
          </dd>
        </div>
        <div className="korum-trust-vault p-5">
          <dt className="font-semibold text-ink-soft">{t('totals.overdue')}</dt>
          <dd className="font-corp text-3xl font-extrabold text-varsity-navy tabular-nums" data-testid="debts-overdue">
            {view.overdue}
          </dd>
        </div>
        <div className="korum-trust-vault p-5">
          <dt className="font-semibold text-ink-soft">{t('totals.blocking')}</dt>
          <dd className="font-corp text-3xl font-extrabold text-varsity-navy tabular-nums" data-testid="debts-blocking">
            {view.blocking}
          </dd>
        </div>
        <div className="korum-trust-vault p-5">
          <dt className="font-semibold text-ink-soft">{t('totals.fullCollection')}</dt>
          <dd className="font-corp text-3xl font-extrabold text-varsity-navy tabular-nums" data-testid="debts-full-collection">
            {view.fullCollection}
          </dd>
        </div>
      </dl>
      <p className="text-sm text-ink-soft" data-testid="debts-rules">
        {t('rules', {
          term: rules.termDays,
          full: rules.fullCollectionDays,
          small: formatCents(rules.smallCents, locale),
          inTerm: formatBps(rules.inTermBps, locale),
          overdue: formatBps(rules.overdueBps, locale)
        })}{' '}
        <Link href="/admin/reglas#deudas" className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline">
          {t('rulesLink')}
        </Link>
      </p>

      <Block id="abiertas" title={t('openTitle', { count: view.open.length })} hint={t('openHint')}>
        <EntityDebts debts={view.open} locale={locale} emptyKey="emptyOpen" />
      </Block>

      <Block id="saldadas" title={t('settledTitle')} hint={t('settledHint')}>
        <EntityDebts debts={view.settled} locale={locale} emptyKey="emptySettled" />
      </Block>
    </div>
  );
}
