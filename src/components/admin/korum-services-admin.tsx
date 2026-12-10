'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { requestKorumServiceAction, withdrawKorumServiceAction, type KorumServiceActionResult } from '@/app/[locale]/(superadmin)/admin/entidades/[orgId]/korum-service-actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { CHARGEBACK_EXPLANATION_MIN, explanationIsUnsafe, explanationLength, normalizeExplanation } from '@/core/finance/chargeback-review-rules';
import { SERVICE_BASE_MAX_CENTS, SERVICE_BASE_MIN_CENTS, SERVICE_CONCEPT_MAX, SERVICE_CONCEPT_MIN, SERVICE_WITHDRAW_EXPLANATION_MAX } from '@/core/finance/korum-payment-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { vatOnTopOf } from '@/core/finance/vat';
import type { KorumServiceRequestStatus } from '@/generated/prisma/enums';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';

export interface AdminServiceRow {
  id: number;
  reference: string;
  concept: string;
  baseCents: number;
  vatCents: number;
  totalCents: number;
  status: KorumServiceRequestStatus;
  createdAt: string;
  closedAt: string | null;
  withdrawExplanation: string | null;
  withdrawnOnClose: boolean;
  chargedBackOnClose: boolean;
  paymentPending: boolean;
}

const STATUS_STYLE = { OPEN: 'bg-amber-100 text-amber-950', PAID: 'bg-emerald-100 text-emerald-950', WITHDRAWN: 'bg-slate-100 text-slate-900' } as const;

/**
 * Servicios de KORUM en la ficha 360º (Sprint 5.20c4, decisiones 233 y 234): pedir a la entidad que pague un servicio (concepto y base sin IVA; el 21 % va encima
 * y se enseña antes de pedirlo) y retirarlo, con una explicación que recibe la entidad, mientras no esté pagado. No es una deuda: si no se paga no pasa nada más.
 * Con un pago en marcha se avisa de que, si se cobra después de retirarlo, se devuelve entero. Con la entidad cerrada solo se ve la lista.
 */
export function KorumServicesAdmin({ organizationId, archived, services }: { organizationId: string; archived: boolean; services: AdminServiceRow[] }) {
  const t = useTranslations('admin.org360.korumServices');
  const format = useFormatter();
  const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeZone: 'Europe/Madrid' });
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  return (
    <div className="flex flex-col gap-4" data-testid="korum-services-admin">
      {archived ? <p className="text-ink-soft">{t('archived')}</p> : <RequestForm organizationId={organizationId} locale={locale} />}
      {services.length === 0 ? (
        <p className="text-ink-soft" data-testid="korum-services-empty">
          {t('empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {services.map((service) => (
            <li key={service.id} className="flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm" data-testid={`admin-korum-service-${service.id}`}>
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">{`${service.reference} · ${service.concept}`}</span>
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${STATUS_STYLE[service.status]}`}>{t(`status.${service.status}`)}</span>
              </span>
              <span className="font-corp tabular-nums">{t('amounts', { base: formatCents(service.baseCents, locale), vat: formatCents(service.vatCents, locale), total: formatCents(service.totalCents, locale) })}</span>
              <span className="text-ink-soft">{t(`when.${service.status}`, { date: day(service.closedAt ?? service.createdAt) })}</span>
              {service.chargedBackOnClose ? <span className="text-ink-soft" data-testid={`admin-korum-service-charged-back-${service.id}`}>{t('chargedBackOnClose')}</span> : null}
              {service.withdrawnOnClose ? (
                <span className="text-ink-soft">{t('withdrawnOnClose')}</span>
              ) : service.withdrawExplanation ? (
                <span className="whitespace-pre-line wrap-anywhere text-ink-soft">{service.withdrawExplanation}</span>
              ) : null}
              {service.status === 'OPEN' && !archived ? <WithdrawForm organizationId={organizationId} service={service} locale={locale} /> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ResultError({ result, failed, organizationId, locale, testId }: { result: KorumServiceActionResult | null; failed: boolean; organizationId: string; locale: Locale; testId: string }) {
  const t = useTranslations('admin.org360.korumServices');
  if (failed) {
    return (
      <p role="alert" className="text-sm font-semibold text-red-900">
        {t('result.FAILED')}
      </p>
    );
  }
  if (!result || result.status === 'DONE') return null;
  return (
    <p role="alert" className="text-sm font-semibold text-red-900" data-testid={testId}>
      {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
      {result.status === 'REAUTH_REQUIRED' ? (
        <>
          {' '}
          <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, `/admin/entidades/${organizationId}`) } }} className="inline-flex min-h-11 items-center underline">
            {t('reauthLink')}
          </Link>
        </>
      ) : null}
    </p>
  );
}

function RequestForm({ organizationId, locale }: { organizationId: string; locale: Locale }) {
  const t = useTranslations('admin.org360.korumServices');
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [concept, setConcept] = useState('');
  const [baseText, setBaseText] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const [result, setResult] = useState<KorumServiceActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  const normalized = normalizeExplanation(concept).replace(/\s+/g, ' ').trim();
  const conceptLength = explanationLength(normalized);
  const conceptError = conceptLength < SERVICE_CONCEPT_MIN || conceptLength > SERVICE_CONCEPT_MAX ? 'LENGTH' : explanationIsUnsafe(normalized) ? 'UNSAFE' : null;
  const baseCents = (() => {
    try {
      const cents = parseEurosToCents(baseText.trim(), locale);
      return cents >= SERVICE_BASE_MIN_CENTS && cents <= SERVICE_BASE_MAX_CENTS ? cents : null;
    } catch (error) {
      if (error instanceof MoneyParseError) return null;
      throw error;
    }
  })();
  const errors = { concept: conceptError !== null, base: baseCents === null };
  const limits = { min: formatCents(SERVICE_BASE_MIN_CENTS, locale), max: formatCents(SERVICE_BASE_MAX_CENTS, locale) };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const first = (['concept', 'base'] as const).find((field) => errors[field]);
    if (first || baseCents === null) {
      setShowErrors(true);
      focusPainted(() => document.getElementById(`${id}-${first ?? 'base'}`));
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await requestKorumServiceAction({ organizationId, service: { concept: normalized, baseCents } });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: 'success', title: t('requested', { reference: response.reference }) });
          setConcept('');
          setBaseText('');
          setShowErrors(false);
          router.refresh();
          focusPainted(() => document.getElementById(`${id}-title`));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  const describedBy = (field: keyof typeof errors) => `${id}-${field}-hint${showErrors && errors[field] ? ` ${id}-${field}-error` : ''}`;
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" aria-labelledby={`${id}-title`} data-testid="korum-service-request">
      <p id={`${id}-title`} tabIndex={-1} className="text-sm text-ink-soft outline-offset-4">
        {t('intro')}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-concept`} className="font-bold text-varsity-navy">
          {t('concept')}
        </label>
        <input
          id={`${id}-concept`}
          type="text"
          autoComplete="off"
          maxLength={SERVICE_CONCEPT_MAX * 2}
          className="min-h-12 w-full rounded-xl border-2 border-varsity-navy bg-white px-4 text-base aria-invalid:border-red-700"
          value={concept}
          aria-invalid={showErrors && errors.concept ? true : undefined}
          aria-describedby={describedBy('concept')}
          onChange={(event) => setConcept(event.target.value)}
          data-testid="korum-service-concept"
        />
        <p id={`${id}-concept-hint`} className="text-sm text-ink-soft">
          {t('conceptHint', { min: SERVICE_CONCEPT_MIN, max: SERVICE_CONCEPT_MAX })}
        </p>
        {showErrors && conceptError ? (
          <p id={`${id}-concept-error`} role="alert" className="text-sm font-semibold text-red-800">
            {t(conceptError === 'LENGTH' ? 'conceptLength' : 'conceptUnsafe', { min: SERVICE_CONCEPT_MIN, max: SERVICE_CONCEPT_MAX })}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-base`} className="font-bold text-varsity-navy">
          {t('base')}
        </label>
        <input
          id={`${id}-base`}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          className="min-h-12 w-full max-w-xs rounded-xl border-2 border-varsity-navy bg-white px-4 text-base tabular-nums aria-invalid:border-red-700"
          value={baseText}
          aria-invalid={showErrors && errors.base ? true : undefined}
          aria-describedby={describedBy('base')}
          onChange={(event) => setBaseText(event.target.value)}
          data-testid="korum-service-base"
        />
        <p id={`${id}-base-hint`} className="text-sm text-ink-soft">
          {t('baseHint', limits)}
        </p>
        {showErrors && errors.base ? (
          <p id={`${id}-base-error`} role="alert" className="text-sm font-semibold text-red-800">
            {t('baseWrong', limits)}
          </p>
        ) : null}
        {/* El IVA va encima de la base (decisión 233), con el mismo redondeo que el servidor y la base de datos. */}
        <p aria-live="polite" className="font-corp text-sm tabular-nums text-varsity-navy" data-testid="korum-service-preview">
          {baseCents !== null ? t('preview', { vat: formatCents(vatOnTopOf(baseCents), locale), total: formatCents(baseCents + vatOnTopOf(baseCents), locale) }) : ''}
        </p>
      </div>
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending} data-testid="korum-service-submit">
        {pending ? t('sending') : t('submit')}
      </button>
      <ResultError result={result} failed={failed} organizationId={organizationId} locale={locale} testId="korum-service-request-error" />
    </form>
  );
}

function WithdrawForm({ organizationId, service, locale }: { organizationId: string; service: AdminServiceRow; locale: Locale }) {
  const t = useTranslations('admin.org360.korumServices');
  const router = useRouter();
  const { toast } = useToast();
  const id = useId();
  const [explanation, setExplanation] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const [result, setResult] = useState<KorumServiceActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const normalized = normalizeExplanation(explanation);
  const length = explanationLength(normalized);
  const error = length < CHARGEBACK_EXPLANATION_MIN || length > SERVICE_WITHDRAW_EXPLANATION_MAX ? 'LENGTH' : explanationIsUnsafe(normalized) ? 'UNSAFE' : null;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (error) {
      setShowErrors(true);
      document.getElementById(`${id}-explanation`)?.focus();
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await withdrawKorumServiceAction({ organizationId, serviceId: service.id, withdrawal: { explanation: normalized } });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: 'success', title: t('withdrawn', { reference: service.reference }) });
          router.refresh();
        } else if (response.status === 'REJECTED' && response.reason === 'NOT_OPEN') {
          router.refresh();
        }
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <details className="mt-2 rounded-xl border border-varsity-navy/15 p-3">
      <summary className="flex min-h-11 cursor-pointer items-center font-bold text-varsity-navy">{t('withdraw', { reference: service.reference })}</summary>
      <form onSubmit={submit} className="mt-2 flex flex-col gap-2" data-testid={`korum-service-withdraw-${service.id}`}>
        {service.paymentPending ? (
          <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 font-semibold text-amber-950" data-testid={`korum-service-payment-pending-${service.id}`}>
            {t('paymentPending')}
          </p>
        ) : null}
        <label htmlFor={`${id}-explanation`} className="font-bold text-varsity-navy">
          {t('explanation')}
        </label>
        <textarea
          id={`${id}-explanation`}
          className="min-h-24 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
          maxLength={SERVICE_WITHDRAW_EXPLANATION_MAX * 2}
          value={explanation}
          aria-invalid={showErrors && error ? true : undefined}
          aria-describedby={`${id}-explanation-hint${showErrors && error ? ` ${id}-explanation-error` : ''}`}
          onChange={(event) => setExplanation(event.target.value)}
          data-testid={`korum-service-withdraw-explanation-${service.id}`}
        />
        <p id={`${id}-explanation-hint`} className="text-ink-soft">
          {t('explanationHint')}
        </p>
        {showErrors && error ? (
          <p id={`${id}-explanation-error`} role="alert" className="font-semibold text-red-800">
            {t(error === 'LENGTH' ? 'explanationLength' : 'explanationUnsafe', { min: CHARGEBACK_EXPLANATION_MIN, max: SERVICE_WITHDRAW_EXPLANATION_MAX })}
          </p>
        ) : null}
        <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending} data-testid={`korum-service-withdraw-submit-${service.id}`}>
          {pending ? t('sending') : t('withdrawSubmit')}
        </button>
        <ResultError result={result} failed={failed} organizationId={organizationId} locale={locale} testId={`korum-service-withdraw-error-${service.id}`} />
      </form>
    </details>
  );
}
