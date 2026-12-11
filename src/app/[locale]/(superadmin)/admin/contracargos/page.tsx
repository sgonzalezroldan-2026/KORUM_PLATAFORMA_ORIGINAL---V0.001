import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Block } from '@/components/admin/entity-action';
import { ChargebackCases } from '@/components/admin/chargeback-cases';
import { HeldRefunds } from '@/components/admin/held-refunds';
import { PendingReviewReturns } from '@/components/admin/pending-review-returns';
import { CurrencyText } from '@/components/ui/currency-text';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requireSuperadminAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { pageParam } from '@/lib/search-params';
import { getConsoleChargebacks } from '@/repositories/console.repository';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'admin.chargebacks' });
  return { title: t('metaTitle') };
}

/**
 * Contracargos en revisión (Sprint 5.19b, decisión 53): arriba, los abiertos (lo que el banco retiró de algo ya liquidado o ya devuelto, que KORUM discute con el
 * banco a través de PAYCOMET), con su cierre; después, las transferencias que KORUM debe tras revisar un contracargo a favor de la entidad (Sprint 5.20c3c), las
 * devoluciones parciales retenidas (Sprint 5.19c), que se liberan o se anulan, y debajo, los últimos cerrados, con su revisión. Abrirla queda en la auditoría;
 * cerrar, revisar un caso o marcar una transferencia pide el segundo factor reciente.
 */
export default async function AdminChargebacksPage({ params, searchParams }: { params: Promise<{ locale: Locale }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { actor } = await requireSuperadminAccess(locale);
  // El caso que se abre desde su alerta (`?caso=12`) se enseña aunque no esté entre los más antiguos.
  const query = await searchParams;
  const asked = query.caso;
  const focusText = typeof asked === 'string' && /^[1-9]\d{0,9}$/.test(asked) ? Number(asked) : null;
  const focusId = focusText !== null && focusText <= 2_147_483_647 ? focusText : null;
  // La página de los cerrados (`?cerrados=2`, N106): la 1 son los más recientes.
  const pageText = pageParam(query.cerrados);
  const [view, t] = await Promise.all([getConsoleChargebacks(getPrisma(), actor, focusId, pageText - 1), getTranslations({ locale, namespace: 'admin.chargebacks' })]);
  const pageHref = (page: number) => ({ pathname: '/admin/contracargos', query: page > 1 ? { cerrados: String(page) } : {}, hash: 'cerrados' });
  const shownPage = view.resolvedPage + 1;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <div className="flex flex-col gap-2">
        <Link href="/admin" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline">
          {t('back')}
        </Link>
        <h1 id="chargebacks-title" tabIndex={-1} className="font-corp text-3xl font-extrabold text-varsity-navy outline-offset-4">
          {t('title')}
        </h1>
        <p className="text-ink-soft">{t('intro')}</p>
      </div>

      <dl className="mobile-stack grid gap-4 md:grid-cols-2">
        <div className="korum-trust-vault p-5">
          <dt className="font-semibold text-ink-soft">{t('totals.inReview')}</dt>
          <dd className="font-corp text-3xl font-extrabold text-varsity-navy" data-testid="chargebacks-in-review">
            <CurrencyText cents={view.inReviewCents} />
          </dd>
        </div>
        <div className="korum-trust-vault p-5">
          <dt className="font-semibold text-ink-soft">{t('totals.claimed')}</dt>
          <dd className="font-corp text-3xl font-extrabold text-varsity-navy" data-testid="chargebacks-claimed">
            <CurrencyText cents={view.claimedCents} />
          </dd>
        </div>
      </dl>
      <p className="text-sm text-ink-soft">{t('claimedNote')}</p>

      <Block id="abiertos" title={t('openTitle', { count: view.openTotal })} hint={t('openHint')}>
        {view.openTotal > view.open.length ? (
          <p className="text-sm font-semibold text-ink-soft" data-testid="chargebacks-capped">
            {t('openCapped', { shown: view.open.length, total: view.openTotal })}
          </p>
        ) : null}
        <ChargebackCases cases={view.open} locale={locale} emptyKey="emptyOpen" />
      </Block>

      <Block id="transferencias" title={t('pendingReturns.title', { count: view.pendingReturns.length })} hint={t('pendingReturns.hint')}>
        <PendingReviewReturns items={view.pendingReturns} locale={locale} />
      </Block>

      <Block id="retenidas" title={t('held.title', { count: view.heldRefunds.filter((item) => item.status === 'ON_HOLD').length })} hint={t('held.hint')}>
        <HeldRefunds items={view.heldRefunds} locale={locale} />
      </Block>

      <Block id="cerrados" title={t('resolvedTitle')} hint={t('resolvedHint')}>
        <ChargebackCases cases={view.resolved} locale={locale} emptyKey="emptyResolved" />
        {shownPage > 1 || view.resolvedHasMore ? (
          <nav aria-label={t('resolvedPages.label')} className="flex flex-wrap items-center gap-4" data-testid="chargebacks-resolved-pages">
            {shownPage > 1 ? (
              <Link href={pageHref(shownPage - 1)} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline" data-testid="chargebacks-resolved-newer">
                {t('resolvedPages.newer')}
              </Link>
            ) : null}
            <span className="text-sm text-ink-soft" aria-current="page">
              {t('resolvedPages.current', { page: shownPage })}
            </span>
            {view.resolvedHasMore ? (
              <Link href={pageHref(shownPage + 1)} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline" data-testid="chargebacks-resolved-older">
                {t('resolvedPages.older')}
              </Link>
            ) : null}
          </nav>
        ) : null}
      </Block>
    </div>
  );
}
