import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { dossierHref } from '@/lib/dossier/dossier-picker-result';
import type { ChargebackCaseView } from '@/services/admin/chargeback-cases.service';
import { ChargebackDecision } from './chargeback-decision';

const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;
/** Qué se sabe de la entidad en un caso abierto: si ha escrito citándolo, si se le pidió información y no ha escrito, si no se le pudo escribir o si no le afecta. */
function entityLine(item: ChargebackCaseView): 'entityMessages' | 'noEntityMessages' | 'entityNotReached' | 'entityNotAsked' {
  if (item.entityMessages > 0) return 'entityMessages';
  if (item.entityAsked) return 'noEntityMessages';
  return item.claimableCents > 0 ? 'entityNotReached' : 'entityNotAsked';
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
              <dd>{format.dateTime(new Date(item.chargedAt), TIME)}</dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.openedAt')}</dt>
              <dd>{format.dateTime(new Date(item.openedAt), TIME)}</dd>
            </div>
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
            <ChargebackDecision caseId={item.id} reference={item.reference} outcomes={item.allowedOutcomes} claimableCents={item.claimableCents} />
          ) : (
            <div className="flex flex-col gap-2 rounded-xl bg-slate-50 p-3 text-sm" data-testid={`chargeback-result-${item.id}`}>
              <p className="flex flex-wrap items-center gap-2">
                {item.outcome ? <span className={`rounded-full px-3 py-1 font-bold ${OUTCOME_STYLE[item.outcome]}`}>{t(`outcomes.${item.outcome}`)}</span> : null}
                {item.resolvedAt ? <span className="text-ink-soft">{format.dateTime(new Date(item.resolvedAt), TIME)}</span> : null}
              </p>
              {item.outcome === 'CLAIMED_FROM_ENTITY' && item.claimedCents !== null ? (
                <p>
                  {t('claimedLine', { reason: item.claimReason ? t(`reasons.${item.claimReason}`) : t('none') })}{' '}
                  <CurrencyText cents={item.claimedCents} className="font-corp font-bold tabular-nums" />
                </p>
              ) : null}
              {item.explanation ? <p className="whitespace-pre-line wrap-anywhere">{item.explanation}</p> : null}
              {item.claimableCents > 0 ? (
                <p className={item.resultNotified ? 'text-ink-soft' : 'font-semibold text-amber-950'} data-testid={`chargeback-notice-${item.id}`}>
                  {t(item.resultNotified ? 'resultSent' : 'resultNotSent')}
                </p>
              ) : null}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
