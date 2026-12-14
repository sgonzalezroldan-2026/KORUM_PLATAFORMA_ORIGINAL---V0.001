import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatCents } from '@/core/finance/money';
import { madridIsoDate } from '@/core/studio/madrid-dates';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { dossierHref } from '@/lib/dossier/dossier-picker-result';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ChargebackCaseView } from '@/services/admin/chargeback-cases.service';
import { ChargebackDecision } from './chargeback-decision';
import { ChargebackReviewForm } from './chargeback-review';

const DAY = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;
/** Un día del calendario (AAAA-MM-DD) a mediodía UTC: en España cae el mismo día, sea invierno o verano. */
const dayOf = (isoDay: string) => new Date(`${isoDay}T12:00:00Z`);
/** Qué se sabe de la entidad en un caso abierto: si ha escrito citándolo, si se le pidió información y no ha escrito, si no se le pudo escribir o si no le afecta. */
function entityLine(item: ChargebackCaseView): 'entityMessages' | 'noEntityMessages' | 'entityNotReached' | 'entityNotAsked' {
  if (item.entityMessages > 0) return 'entityMessages';
  if (item.entityAsked) return 'noEntityMessages';
  return item.claimableCents > 0 ? 'entityNotReached' : 'entityNotAsked';
}

type Translate = Awaited<ReturnType<typeof getTranslations>>;
type Format = Awaited<ReturnType<typeof getFormatter>>;

/** Cómo se revisó un caso cerrado (Sprint 5.20c3c, N35): el resultado, la explicación, lo perdonado, lo que se le devuelve y si ya se le transfirió. */
function ReviewSummary({ review, t, format, locale }: { review: NonNullable<ChargebackCaseView['review']>; t: Translate; format: Format; locale: Locale }) {
  return (
    <div className="flex flex-col gap-2 border-t-2 border-varsity-navy/10 pt-2" data-testid={`chargeback-review-summary-${review.id}`}>
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-bold text-varsity-navy">{t('reviewSummary.title')}</span>
        <span className={`rounded-full px-3 py-1 font-bold ${review.outcome === 'IN_FAVOR' ? 'bg-emerald-100 text-emerald-950' : 'bg-amber-100 text-amber-950'}`}>{t(`reviewSummary.${review.outcome}`)}</span>
        <span className="text-ink-soft">{format.dateTime(new Date(review.reviewedAt), MADRID_DATE_TIME)}</span>
      </p>
      <p className="whitespace-pre-line wrap-anywhere">{review.explanation}</p>
      {review.outcome === 'IN_FAVOR' ? (
        <dl className="mobile-stack grid gap-2 sm:grid-cols-3">
          <div>
            <dt className="font-semibold text-varsity-navy">{t('reviewSummary.forgiven')}</dt>
            <dd className="font-corp tabular-nums">
              <CurrencyText cents={review.forgivenCents} />
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-varsity-navy">{t('reviewSummary.returned')}</dt>
            <dd className="font-corp tabular-nums">
              <CurrencyText cents={review.returnCents} />
            </dd>
          </div>
          {review.offsetCents > 0 ? (
            <div>
              <dt className="font-semibold text-varsity-navy">{t('reviewSummary.offset')}</dt>
              <dd className="font-corp tabular-nums">
                <CurrencyText cents={review.offsetCents} />
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {review.pendingCents > 0 ? (
        <p className="font-semibold text-amber-950">
          <a href={`#transferencia-${review.id}`} className="inline-flex min-h-11 items-center underline">
            {t('reviewSummary.pendingTransfer', { amount: formatCents(review.pendingCents, locale) })}
          </a>
        </p>
      ) : null}
      {review.returnedAt && review.returnReference ? <p>{t('reviewSummary.returnedLine', { date: format.dateTime(new Date(review.returnedAt), MADRID_DATE_TIME), reference: review.returnReference })}</p> : null}
      <p className={review.entityNotified ? 'text-ink-soft' : 'font-semibold text-amber-950'}>{t(review.entityNotified ? 'reviewSummary.notified' : 'reviewSummary.notNotified')}</p>
    </div>
  );
}

const OUTCOME_STYLE = { WON: 'bg-emerald-100 text-emerald-950', ASSUMED_BY_KORUM: 'bg-slate-100 text-slate-900', CLAIMED_FROM_ENTITY: 'bg-amber-100 text-amber-950' } as const;

/**
 * Tarjetas de los contracargos en revisión (Sprint 5.19b, decisión 53). Cada una enseña lo que hace falta para discutirlo con el banco a través de PAYCOMET: el
 * pedido, cuándo se cobró, la campaña y el expediente de la aportación (con la lectura del QR en la puerta o el puesto, si la hay), cuánto está en revisión,
 * cuánto llegó a la entidad (lo único que se le puede reclamar), la tasa y las consultas de la entidad que citan la referencia. Sin datos de quien pagó. Debajo,
 * el cierre; en las cerradas, cómo se cerraron.
 */
export async function ChargebackCases({ cases, locale, emptyKey }: { cases: ChargebackCaseView[]; locale: Locale; emptyKey: 'emptyOpen' | 'emptyResolved' }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'admin.chargebacks' }), getFormatter({ locale })]);
  const today = madridIsoDate(new Date());
  if (cases.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid={`chargebacks-${emptyKey}`}>
        {t(emptyKey)}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-4" data-testid={emptyKey === 'emptyOpen' ? 'chargebacks-open' : 'chargebacks-resolved'}>
      {cases.map((item) => (
        <li key={item.id} id={`caso-${item.id}`} className="flex scroll-mt-24 flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid={`chargeback-case-${item.id}`}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex flex-col gap-1">
              <h3 className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">{`${item.reference} · ${item.initiativeTitle}`}</h3>
              <Link href={`/admin/entidades/${item.organizationId}`} className="inline-flex min-h-11 w-fit items-center font-semibold text-varsity-navy underline">
                {item.organizationName}
              </Link>
            </div>
            <p className={`rounded-full px-3 py-1 text-sm font-bold ${item.kind === 'SETTLED' ? 'bg-amber-100 text-amber-950' : 'bg-slate-100 text-slate-900'}`}>{t(`kinds.${item.kind}`)}</p>
          </div>
          <dl className="mobile-stack grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="font-bold text-varsity-navy">{t(item.status === 'OPEN' ? 'fields.inReview' : 'fields.wasInReview')}</dt>
              <dd className="font-corp tabular-nums">
                <CurrencyText cents={item.amountCents} />
              </dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.claimable')}</dt>
              <dd className="font-corp tabular-nums">
                <CurrencyText cents={item.claimableCents} />
              </dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.chargedAt')}</dt>
              <dd>{format.dateTime(new Date(item.chargedAt), MADRID_DATE_TIME)}</dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.openedAt')}</dt>
              <dd>{format.dateTime(new Date(item.openedAt), MADRID_DATE_TIME)}</dd>
            </div>
            {item.status === 'OPEN' && item.claimableCents > 0 ? (
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.evidenceDue')}</dt>
                <dd data-testid={`chargeback-evidence-due-${item.id}`}>{format.dateTime(dayOf(item.evidenceDueDate), DAY)}</dd>
              </div>
            ) : null}
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.order')}</dt>
              <dd className="font-corp tabular-nums wrap-anywhere">{item.paycometOrder ?? t('none')}</dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.fee')}</dt>
              <dd className="font-corp tabular-nums">
                <CurrencyText cents={item.feeCents} />
              </dd>
            </div>
          </dl>
          <div className="flex flex-col gap-1 text-sm">
            <a href={dossierHref('console', 'contribution', item.contributionId, locale)} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid={`chargeback-dossier-${item.id}`}>
              {t('dossier')}
            </a>
            <p className="text-ink-soft">{t('dossierHint')}</p>
            {item.status === 'OPEN' ? (
              <p data-testid={`chargeback-messages-${item.id}`}>
                {t(entityLine(item), { count: item.entityMessages, reference: item.reference })}{' '}
                {entityLine(item) === 'entityMessages' ? (
                  <Link href="/admin/soporte" className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline">
                    {t('toSupport')}
                  </Link>
                ) : null}
              </p>
            ) : null}
          </div>
          {item.claimWaitsPayout ? (
            <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950" data-testid={`chargeback-claim-waits-${item.id}`}>
              {t('claimWaitsPayout')}
            </p>
          ) : null}
          {item.entityClosed ? (
            <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950" data-testid={`chargeback-entity-closed-${item.id}`}>
              {t('entityClosed')}
            </p>
          ) : null}
          {item.status === 'OPEN' && !item.allowedOutcomes.includes('WON') ? (
            <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950" data-testid={`chargeback-won-unavailable-${item.id}`}>
              {t('wonUnavailable')}
            </p>
          ) : null}
          {item.status === 'OPEN' ? (
            <ChargebackDecision caseId={item.id} reference={item.reference} outcomes={item.allowedOutcomes} korumReasons={item.allowedKorumReasons} claimableCents={item.claimableCents} feeCents={item.feeCents} />
          ) : (
            <div className="flex flex-col gap-2 rounded-xl bg-slate-50 p-3 text-sm" data-testid={`chargeback-result-${item.id}`}>
              <p className="flex flex-wrap items-center gap-2">
                {item.outcome ? <span className={`rounded-full px-3 py-1 font-bold ${OUTCOME_STYLE[item.outcome]}`}>{t(`outcomes.${item.outcome}`)}</span> : null}
                {item.resolvedAt ? <span className="text-ink-soft">{format.dateTime(new Date(item.resolvedAt), MADRID_DATE_TIME)}</span> : null}
              </p>
              {item.outcome === 'CLAIMED_FROM_ENTITY' && item.claimedCents !== null ? (
                <p>
                  {t('claimedLine', { reason: item.claimReason ? t(`reasons.${item.claimReason}`) : t('none') })}{' '}
                  <CurrencyText cents={item.claimedCents} className="font-corp font-bold tabular-nums" />
                </p>
              ) : null}
              {item.outcome === 'CLAIMED_FROM_ENTITY' && item.claimFeeCents !== null && item.claimFeeCents > 0 ? (
                <p data-testid={`chargeback-claim-fee-${item.id}`}>
                  {t('claimFeeLine', { fee: formatCents(item.claimFeeCents, locale), vat: formatCents(item.claimFeeVatCents ?? 0, locale) })}
                </p>
              ) : null}
              {/* Con la tasa, el total que se reclama, como en la decisión y en la deuda (N107). */}
              {item.outcome === 'CLAIMED_FROM_ENTITY' && item.claimedCents !== null && item.claimFeeCents !== null && item.claimFeeCents > 0 ? (
                <p className="font-semibold" data-testid={`chargeback-claim-total-${item.id}`}>
                  {t('claimTotalLine')}{' '}
                  <CurrencyText cents={item.claimedCents + item.claimFeeCents + (item.claimFeeVatCents ?? 0)} className="font-corp font-bold tabular-nums" />
                </p>
              ) : null}
              {item.outcome === 'ASSUMED_BY_KORUM' && item.korumReason ? <p data-testid={`chargeback-korum-reason-line-${item.id}`}>{t('korumReasonLine', { reason: t(`korumReasons.${item.korumReason}`) })}</p> : null}
              {item.explanation ? <p className="whitespace-pre-line wrap-anywhere">{item.explanation}</p> : null}
              {item.claimableCents > 0 ? (
                <p className={item.resultNotified ? 'text-ink-soft' : 'font-semibold text-amber-950'} data-testid={`chargeback-notice-${item.id}`}>
                  {t(item.resultNotified ? 'resultSent' : 'resultNotSent')}
                </p>
              ) : null}
              {item.review ? <ReviewSummary review={item.review} t={t} format={format} locale={locale} /> : null}
              {item.reviewOutside ? (
                <p className="rounded-xl bg-amber-50 p-3 text-amber-950" data-testid={`chargeback-review-outside-${item.id}`}>
                  {t('reviewOutside')}
                </p>
              ) : null}
              {item.reviewable ? (
                <ChargebackReviewForm caseId={item.id} reference={item.reference} preview={item.reviewPreview} requests={item.reviewRequests} deadline={item.reviewDeadline} today={today} />
              ) : null}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
