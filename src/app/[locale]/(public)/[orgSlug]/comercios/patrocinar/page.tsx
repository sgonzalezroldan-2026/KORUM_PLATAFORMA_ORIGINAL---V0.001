import type { Metadata } from 'next';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { SponsorForm } from '@/components/checkout/sponsor-form';
import { EmptyState } from '@/components/ui/empty-state';
import { getEnv } from '@/config/env';
import { signCheckoutResult, verifyCheckoutResult } from '@/core/checkout/checkout-rules';
import { entitySponsorshipBlock } from '@/core/onboarding/for-profit-school';
import { sponsorFeeBpsFor } from '@/core/sponsors/sponsorship-rules';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { getPrisma } from '@/lib/prisma';
import { firstParam as first } from '@/lib/search-params';
import { sponsorDocumentPath, sponsorsPath } from '@/lib/seo/portal-routes';
import { getEntitySponsorshipContext, loadEntitySponsorshipResult } from '@/repositories/sponsorship.repository';
import { ResourceNotFoundError } from '@/repositories/tenant-guard';
import { legalMarkerValues } from '@/services/legal/legal-page-data';
import { currentPaymentTerms } from '@/services/legal/payment-acceptance';
import { startSponsorshipAction } from '../../iniciativas/[id]/aportar/actions';

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string }>;
  searchParams: Promise<{ pedido?: string | string[]; sig?: string | string[] }>;
}

/** Lee la vuelta de cada pago y el estado del colegio: nunca se genera ni se guarda en caché (el `layout` del portal regenera cada 60 s). */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale: isLocale(locale) ? locale : 'es', namespace: 'portal.entitySponsorship' });
  // Es un formulario de pago: no aporta nada a un buscador y su vuelta lleva el pedido de un comercio.
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

/**
 * «Patrocinar el colegio» (Sprint 5.22b, decisión 244): un comercio patrocina a un colegio con ánimo de lucro **sin campaña**, con los mismos niveles, el mismo
 * pago y la misma moderación de 14 días que en una campaña; al admitirse, el nivel y el IVA de la entidad entran en su Fondo de actividades. Solo existe cuando
 * el colegio ha declarado que factura con IVA y ya ha publicado un evento o una venta de vales. Con `?pedido=&sig=` (la vuelta de Paycomet) dice cómo ha ido.
 */
export default async function EntitySponsorshipPage({ params, searchParams }: PageProps) {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'portal.entitySponsorship' }), getFormatter({ locale })]);
  const search = await searchParams;
  const secret = getEnv().DATA_HMAC_SECRET;
  const order = first(search.pedido);
  const directory = (
    <Link href={sponsorsPath(orgSlug)} className="tactile-btn">
      {t('directory')}
    </Link>
  );

  if (order) {
    const result = verifyCheckoutResult(secret, order, first(search.sig)) ? await loadEntitySponsorshipResult(getPrisma(), orgSlug, order) : null;
    if (!result?.sponsor) return <EmptyState icon="🧾" title={t('result.invalidTitle')} description={t('result.invalid')} headingLevel={1} role="alert" action={directory} />;
    // No admitido por el colegio en sus 14 días: se le devuelve el 100 % (nivel, IVA y gestión), con su rectificativa.
    if (result.status === 'REFUND_PENDING' || result.status === 'REFUNDED') {
      return <EmptyState icon="↩️" title={t('result.refundedTitle')} description={t('result.refunded')} headingLevel={1} action={directory} />;
    }
    // Un contracargo anula el pago: ni «confirmando» ni «no se te ha cobrado».
    if (result.status === 'CHARGEBACK') {
      return <EmptyState icon="⚠️" title={t('result.chargebackTitle')} description={t('result.chargeback')} headingLevel={1} role="alert" action={directory} />;
    }
    const done = result.status === 'COMPLETED';
    const failed = result.status === 'FAILED';
    const admitted = done && result.sponsor.status !== 'PENDING';
    const documents = `${sponsorDocumentPath(orgSlug, 'justificante')}?${new URLSearchParams({ pedido: order, sig: signCheckoutResult(secret, order) }).toString()}`;
    return (
      <EmptyState
        icon={done ? '🎉' : failed ? '⚠️' : '⏳'}
        title={t(done ? 'result.doneTitle' : failed ? 'result.failedTitle' : 'result.pendingTitle')}
        description={
          admitted && result.sponsor.expiresAt
            ? t('result.admitted', { name: result.sponsor.name, date: format.dateTime(result.sponsor.expiresAt, { dateStyle: 'long', timeZone: 'Europe/Madrid' }) })
            : t(done ? 'result.done' : failed ? 'result.failed' : 'result.pending', { name: result.sponsor.name })
        }
        headingLevel={1}
        playful={done}
        action={
          done ? (
            <Link href={documents} className="tactile-btn">
              {t('result.documents')}
            </Link>
          ) : (
            directory
          )
        }
      />
    );
  }

  let context;
  try {
    context = await getEntitySponsorshipContext(getPrisma(), orgSlug);
  } catch (error) {
    if (error instanceof ResourceNotFoundError) notFound();
    throw error;
  }
  const { organization, anchorId } = context;
  const block = entitySponsorshipBlock({ legalForm: organization.legalForm, sponsorMode: organization.sponsorMode, anchorId, tiersCount: organization.sponsorTiersCents.length });
  // Solo los colegios con ánimo de lucro tienen esta página; los demás reciben a sus comercios por sus campañas.
  if (block === 'NOT_FOR_PROFIT') notFound();
  if (block !== null) {
    return <EmptyState icon="🏪" title={t('closed.title', { name: organization.name })} description={t('closed.description', { name: organization.name })} headingLevel={1} action={directory} />;
  }
  const [terms, markers] = await Promise.all([currentPaymentTerms(getPrisma(), 'SPONSOR', locale), legalMarkerValues(getPrisma())]);

  return (
    <section className="mobile-stack mx-auto flex max-w-xl flex-col gap-4 px-4 py-8" aria-labelledby="entity-sponsorship-title">
      <header className="flex flex-col gap-1">
        <h1 id="entity-sponsorship-title" className="font-joy text-3xl font-bold wrap-anywhere text-varsity-navy">
          {t('title', { name: organization.name })}
        </h1>
        <p className="text-ink-soft">{t('intro', { name: organization.name })}</p>
      </header>
      <div className="rounded-3xl border border-patio-rule bg-white p-5">
        <SponsorForm
          orgSlug={orgSlug}
          initiativeId={null}
          offer={{
            tiersCents: [...organization.sponsorTiersCents].sort((a, b) => a - b),
            feeBps: sponsorFeeBpsFor(organization, 'ADVERTISING'),
            mode: 'ADVERTISING',
            certificate: false,
            matchingAvailable: false,
            terms
          }}
          entity={{ name: organization.name, holder: organization.legalName, company: { legalName: markers.legalName?.trim() || null, privacyEmail: markers.privacyEmail?.trim() || null } }}
          initial={null}
          startAction={startSponsorshipAction}
        />
      </div>
    </section>
  );
}
