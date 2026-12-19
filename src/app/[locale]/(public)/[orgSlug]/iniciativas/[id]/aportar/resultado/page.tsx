import type { Metadata } from 'next';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ClearCheckoutDraft, Confetti, PendingRefresh, RisingProgress } from '@/components/checkout/checkout-celebration';
import { MotiveSurvey } from '@/components/checkout/motive-survey';
import { PlausibleEventBeacon } from '@/components/measure/measure-beacons';
import { SponsorshipResult } from '@/components/checkout/sponsorship-result';
import { ResultShare } from '@/components/checkout/result-share';
import { EmptyState } from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { getEnv } from '@/config/env';
import { checkoutOutcome, paidNotice, resultNavigation, verifyCheckoutResult } from '@/core/checkout/checkout-rules';
import { formatCents } from '@/core/finance/money';
import { percentOf } from '@/core/public/catalog';
import { groupSlug, orderedGroupNames } from '@/core/public/course-challenge';
import { localizeRow } from '@/core/public/view-model';
import { signPassView } from '@/core/ticketing/qr-signature';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { getPrisma } from '@/lib/prisma';
import { firstParam as first } from '@/lib/search-params';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { checkoutPath, INITIATIVE_ID_PATTERN, initiativePath, passPath, portalPath } from '@/lib/seo/portal-routes';
import { JUST_PAID_MS } from '@/core/measure/funnel-rules';
import { getCheckoutResult } from '@/repositories/checkout.repository';
import { getSponsorshipResult } from '@/repositories/sponsorship.repository';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale: isLocale(locale) ? locale : 'es', namespace: 'portal.result' });
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string; id: string }>;
  searchParams: Promise<{ pedido?: string | string[]; sig?: string | string[] }>;
}

const linkClass = 'inline-flex min-h-12 items-center justify-center gap-2 rounded-[var(--radius-control)] px-4 text-center font-extrabold';

/**
 * Vuelta del pago (QA-F10): celebración con el nuevo avance y la opción de compartir, espera de la confirmación o explicación del rechazo en
 * lenguaje llano con «Probar otra vez» y el otro método sin perder lo elegido. El estado sale **solo** de lo que guardó el webhook firmado; el
 * enlace lleva su propia firma (solo lo recibe quien pagó) y no se indexa ni se envía en el `Referer`.
 */
export default async function CheckoutResultPage({ params, searchParams }: PageProps) {
  const { locale, orgSlug, id } = await params;
  if (!isLocale(locale) || !INITIATIVE_ID_PATTERN.test(id)) notFound();
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'portal.result' });
  const query = await searchParams;
  const order = first(query.pedido);
  const env = getEnv();
  const initiativeId = Number(id);

  const signature = first(query.sig);
  const verified = verifyCheckoutResult(env.DATA_HMAC_SECRET, order, signature);
  const row = verified ? await getCheckoutResult(getPrisma(), orgSlug, initiativeId, order) : null;
  if (!row && verified) {
    // Un pedido `KS…` es de un comercio: tiene su propia vuelta (documentos, revisión del centro).
    const sponsorship = await getSponsorshipResult(getPrisma(), orgSlug, initiativeId, order);
    if (sponsorship) return <SponsorshipResult row={sponsorship} orgSlug={orgSlug} initiativeId={initiativeId} locale={locale} order={order} signature={signature} />;
  }
  // Sin pedido válido no se sabe si la ficha sigue abierta: se lleva a la portada, que existe siempre que exista la entidad.
  if (!row) return <EmptyState icon="🧾" title={t('invalid.title')} description={t('invalid.description')} headingLevel={1} role="alert" action={<Link href={portalPath(orgSlug)} className={`${linkClass} bg-varsity-navy text-white`}>{t('toPortal')}</Link>} />;

  const { initiative } = row;
  const title = localizeRow({ title: initiative.title, description: '', translationsJson: initiative.translationsJson }, locale, initiative.organization.contentLocale).row.title;
  const outcome = checkoutOutcome(row.status, row.createdAt, new Date());
  // La pregunta y el aviso de pago a la estadística son de quien acaba de pagar: quien reabre el enlace del recibo días después no vuelve a contar ni se vuelve a preguntar.
  const justPaid = new Date().getTime() - row.createdAt.getTime() < JUST_PAID_MS;
  const method = row.paymentMethod === 'BIZUM' ? 'BIZUM' : 'CARD';
  const otherMethod = method === 'BIZUM' ? 'CARD' : 'BIZUM';
  // La campaña pudo cerrarse mientras se pagaba (Sprint 5.5): su ficha ya no es pública y su enlace daría un 404.
  const nav = resultNavigation(initiative.status);
  const back = nav.showInitiative ? (
    <Link href={initiativePath(orgSlug, initiativeId)} className={`${linkClass} border-2 border-patio-rule-strong bg-white text-varsity-navy`}>{t('back')}</Link>
  ) : (
    <Link href={portalPath(orgSlug)} className={`${linkClass} border-2 border-patio-rule-strong bg-white text-varsity-navy`} data-testid="result-to-portal">{t('backToEntity', { entity: initiative.organization.name })}</Link>
  );

  if (outcome === 'FAILED' || outcome === 'UNCONFIRMED') {
    // Lo elegido viaja también en la URL (sin email ni NIF): si al volver de Bizum se abre otra pestaña, no se pierde.
    const hint = new URLSearchParams({ reintento: '1' });
    if (row.type === 'DONATION') {
      hint.set('importe', String(row.amountCents));
      hint.set('aportacion', String(row.guaranteeContributionCents));
    } else if (row.ticketQuantity) hint.set('cantidad', String(row.ticketQuantity));
    if (row.groupName) hint.set('grupo', groupSlug(row.groupName));
    const retry = `${checkoutPath(orgSlug, initiativeId)}?${hint.toString()}`;
    return (
      <section className="korum-trust-vault mx-auto max-w-lg space-y-4 p-6 text-center" aria-labelledby="result-title">
        <h1 id="result-title" className="font-joy text-2xl font-bold text-varsity-navy">
          {outcome === 'FAILED' ? t(`failed.title.${method}`) : t('unconfirmed.title')}
        </h1>
        <p role="alert" className="font-semibold text-ink">
          {outcome === 'FAILED' ? t('failed.description') : t('unconfirmed.description')}
        </p>
        {nav.canRetry ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <Link href={`${retry}&metodo=${method}`} className={`${linkClass} bg-varsity-emerald text-white`}>{t('failed.retry')}</Link>
            <Link href={`${retry}&metodo=${otherMethod}`} className={`${linkClass} bg-varsity-navy text-white`}>{t(`failed.switchTo.${otherMethod}`)}</Link>
          </div>
        ) : (
          <p className="rounded-xl bg-patio-cream p-3 text-ink" data-testid="result-closed">{t('closedNoRetry')}</p>
        )}
        {back}
      </section>
    );
  }

  if (outcome === 'PENDING') {
    return (
      <section className="korum-trust-vault mx-auto max-w-lg space-y-4 p-6 text-center" aria-labelledby="result-title">
        <h1 id="result-title" className="font-joy text-2xl font-bold text-varsity-navy">
          {t('pending.title')}
        </h1>
        <p role="status" className="text-ink">
          {t('pending.description')}
        </p>
        <PendingRefresh />
        {back}
      </section>
    );
  }

  // El pago entró o se devuelve: lo que se cuenta depende de cómo está ahora la campaña (nunca «ya suma» en una que se está devolviendo).
  const notice = paidNotice(outcome, initiative.status, row.status);
  if (notice !== 'confirmed') {
    return (
      <section className="korum-trust-vault mx-auto max-w-lg space-y-4 p-6 text-center" aria-labelledby="result-title" data-testid="result-notice" data-notice={notice}>
        {outcome === 'CONFIRMED' ? <ClearCheckoutDraft initiativeId={initiativeId} /> : null}
        <h1 id="result-title" className="font-joy text-2xl font-bold text-varsity-navy">
          {t(`paid.${notice}.title`)}
        </h1>
        <p role="status" className="text-ink">
          {t(`paid.${notice}.description`)}
        </p>
        {notice === 'deciding' || notice === 'failedCampaign' ? <p className="text-sm text-ink-soft">{t('confirmed.receipt')}</p> : null}
        {back}
      </section>
    );
  }

  const ticketing = row.type === 'TICKET';
  // Venta de vales (Sprint 5.14b): el avance va en vales sobre el tope o, sin tope, sobre el objetivo orientativo. Una aportación «sin producto» no mueve los vales.
  const vouchers = initiative.ticketSubtype === 'VOUCHER';
  const noProduct = vouchers && row.voucherNoProduct;
  const units = vouchers ? (initiative.ticketMax ?? initiative.voucherTargetCount ?? 0) : (initiative.ticketMax ?? 0);
  const toPct = ticketing ? percentOf(initiative.ticketsSold, units) : percentOf(initiative.raisedCents, initiative.goalCents);
  const fromPct = ticketing ? percentOf(initiative.ticketsSold - (row.ticketQuantity ?? 0), units) : percentOf(initiative.raisedCents - row.amountCents, initiative.goalCents);
  const heading = noProduct ? t('confirmed.titleNoProduct') : vouchers ? t('confirmed.titleVouchers') : ticketing ? t('confirmed.titleTickets') : t('confirmed.title');
  const reachedLabel = vouchers ? (initiative.ticketMax !== null ? t('confirmed.vouchersSoldOut') : t('confirmed.vouchersTargetReached')) : ticketing ? t('confirmed.soldOut') : t('confirmed.goalReached');
  const course = row.groupName && initiative.rewardEnabled ? initiative.courses.find((entry) => entry.groupName === row.groupName) : undefined;
  const pass = row.ticketPass && !row.ticketPass.revokedAt ? row.ticketPass : null;
  const shareGroups = initiative.rewardEnabled ? orderedGroupNames(initiative.organization.vertical, initiative.organization.participationGroupsJson).map((name) => ({ slug: groupSlug(name), name })) : [];
  // Se celebra el pago que llega al 100 %, no los que vienen después (una venta sin tope sigue vendiendo pasado su objetivo), y nunca una aportación «sin
  // producto», que llega con la venta ya agotada (auditoría financiera del 5.14b). En una campaña, la que cruza la meta (o la completa ya conseguida) lo celebra.
  const reached = vouchers ? !noProduct && fromPct < 100 && toPct >= 100 : toPct >= 100;

  return (
    <section className="korum-trust-vault mx-auto max-w-lg space-y-5 p-6 text-center" aria-labelledby="result-title" data-testid="checkout-celebration">
      <ClearCheckoutDraft initiativeId={initiativeId} />
      {/* El pago confirmado, a Plausible si está conectado, atribuido a la ficha: esta vuelta lleva un enlace firmado que nunca sale de aquí. */}
      {justPaid ? <PlausibleEventBeacon name="payment_success" path={initiativePath(orgSlug, initiativeId)} /> : null}
      {reached ? <Confetti /> : null}
      <h1 id="result-title" className="flex flex-col items-center gap-2 font-joy text-2xl font-semibold text-varsity-navy">
        <Icon name={noProduct ? 'heart' : vouchers ? 'receipt' : ticketing ? 'ticket' : 'heart'} size={28} className="text-amber-800" />
        {heading}
      </h1>
      <p lang={initiative.organization.contentLocale === locale ? undefined : initiative.organization.contentLocale} className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">
        {title}
      </p>
      <p className="font-corp font-bold tabular-nums text-ink">{t('confirmed.paid', { total: formatCents(row.totalChargedCents, locale) })}</p>
      <div className="space-y-2">
        <RisingProgress fromPct={fromPct} toPct={toPct} label={t('confirmed.progressLabel', { title })} />
        <p className="font-corp text-sm font-bold tabular-nums text-ink-soft">{t('confirmed.pct', { pct: toPct })}</p>
        <p role="status" className="font-joy text-lg font-bold text-emerald-900">
          <span aria-hidden="true">{reached ? '🎉 ' : '💛 '}</span>
          {reached ? reachedLabel : t('confirmed.count', { count: initiative.totalContributions })}
        </p>
      </div>
      {course ? (
        // Reto del curso conseguido: la pegatina «salta» (EXPERIENCIA §6). Siempre en positivo y sin comparar con otros cursos (Regla 03 §6).
        course.familiesCount >= Math.max(1, initiative.targetFamiliesPerCourse) ? (
          <p className="die-cut-sticker korum-sticker-pop mx-auto inline-flex items-center gap-1.5 text-sm" data-testid="course-reached">
            <Icon name="trophy" size={16} />
            {t('confirmed.groupReached', { group: course.groupName, count: course.familiesCount })}
          </p>
        ) : (
          <p className="die-cut-sticker mx-auto inline-flex text-sm">{t('confirmed.group', { group: course.groupName, count: course.familiesCount, target: initiative.targetFamiliesPerCourse })}</p>
        )
      ) : null}
      {pass ? (
        <div className="space-y-2 rounded-[var(--radius-control)] border border-varsity-line bg-white p-4">
          {vouchers && initiative.voucherValidUntil ? (
            <div className="space-y-1 text-sm text-ink" data-testid="result-vouchers">
              <p className="font-bold">{t('confirmed.vouchersBought', { count: row.ticketQuantity ?? 0, date: (await getFormatter({ locale })).dateTime(initiative.voucherValidUntil, { dateStyle: 'long', timeZone: 'Europe/Madrid' }) })}</p>
              <p>{t('confirmed.vouchersRefund')}</p>
            </div>
          ) : null}
          <p className="font-mono text-sm text-ink-soft">{t('confirmed.serial', { serial: pass.serialCode })}</p>
          <Link href={`${passPath(orgSlug, pass.uuid)}?sig=${signPassView(env.QR_HMAC_SECRET, pass.uuid)}`} className={`${linkClass} w-full bg-varsity-navy text-white hover:bg-varsity-navy-deep`} data-testid="view-pass">
            <Icon name={vouchers ? 'receipt' : 'ticket'} />
            {vouchers ? t('confirmed.viewVouchers') : t('confirmed.viewPass')}
          </Link>
          <p className="text-sm text-ink-soft">{vouchers ? t('confirmed.vouchersEmail') : t('confirmed.ticketsEmail')}</p>
        </div>
      ) : (
        <p className="text-sm text-ink-soft" data-testid={noProduct ? 'result-no-product' : undefined}>{noProduct ? t('confirmed.noProductReceipt') : t('confirmed.receipt')}</p>
      )}
      {/* «Para que se sumen más familias» solo mientras la campaña recauda: conseguida o cerrada ya no admite aportaciones. Botón principal de WhatsApp con el reto del
          curso en positivo (Sprint 5.25a, R-05). */}
      {nav.canRetry ? (
        <ResultShare
          initiativeId={initiativeId}
          title={title}
          entityName={initiative.organization.name}
          url={absoluteUrl(locale, initiativePath(orgSlug, initiativeId))}
          groups={shareGroups}
          kind={vouchers && !noProduct ? 'VOUCHER' : ticketing && !vouchers ? 'TICKET' : 'DONATION'}
          pct={toPct}
          course={course ? { name: course.groupName, slug: groupSlug(course.groupName), families: course.familiesCount, target: initiative.targetFamiliesPerCourse, reward: initiative.rewardText } : null}
        />
      ) : null}
      {/* Una pregunta de un toque, solo tras una donación y una vez por pago (Sprint 5.26, R-28). */}
      {row.type === 'DONATION' && !row.motiveAsked && justPaid ? <MotiveSurvey orgSlug={orgSlug} initiativeId={initiativeId} order={order} signature={signature} hasChallenge={course !== undefined} /> : null}
      {back}
    </section>
  );
}
