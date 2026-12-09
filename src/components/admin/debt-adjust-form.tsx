'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { adjustEntityDebtAction, type DebtAdjustActionResult } from '@/app/[locale]/(superadmin)/admin/deudas/actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationIsUnsafe, explanationLength, normalizeExplanation } from '@/core/finance/chargeback-review-rules';
import { DEBT_ADJUST_REASONS, type DebtAdjustReason } from '@/core/finance/entity-debt-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import type { EntityDebtOrigin } from '@/generated/prisma/enums';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';

type Action = 'REDUCE' | 'EXTEND' | 'LIFT_BLOCK';

/**
 * Lo que el Super-Admin puede hacer con una deuda viva (Sprint 5.20c, decisiones 193 y 194): rebajarla (con un motivo de la lista; si llevaba factura, sale su
 * rectificativa por lo rebajado) o dejar de reclamarla porque no se paga (lo pierde KORUM y la factura no se toca), ampliar su plazo (lo que levanta el bloqueo) o,
 * si bloquea publicar, levantar el bloqueo. Siempre con una explicación, que la entidad recibe por email. Si caducó el segundo factor lo dice y enlaza a pasarlo otra
 * vez; si otra persona o una liquidación ya la cambió, ofrece recargar. Al terminar, recarga la página.
 */
export function DebtAdjustForm({
  debtId,
  reference,
  origin,
  invoiced,
  outstandingCents,
  hasInvoice,
  blocksPublishing,
  minDay,
  maxDay
}: {
  debtId: number;
  reference: string;
  origin: EntityDebtOrigin;
  /** ¿Lleva factura? El cargo por las devoluciones y la comisión que correspondía de una deuda por incumplimiento (no lo reclamado ni una penalización). */
  invoiced: boolean;
  outstandingCents: number;
  hasInvoice: boolean;
  blocksPublishing: boolean;
  minDay: string;
  maxDay: string;
}) {
  const t = useTranslations('admin.debts.adjust');
  const tReasons = useTranslations('admin.debts.reasons');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [chosenAction, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState<DebtAdjustReason | ''>('');
  const [amountText, setAmountText] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [explanation, setExplanation] = useState('');
  const [result, setResult] = useState<DebtAdjustActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [showErrors, setShowErrors] = useState(false);

  const actions: Action[] = blocksPublishing ? ['REDUCE', 'EXTEND', 'LIFT_BLOCK'] : ['REDUCE', 'EXTEND'];
  // Tras recargar (otra persona la amplió, por ejemplo), una acción que ya no se ofrece deja de estar elegida.
  const action = chosenAction !== null && actions.includes(chosenAction) ? chosenAction : null;
  const normalized = normalizeExplanation(explanation);
  const explanationShort = explanationLength(normalized) < CHARGEBACK_EXPLANATION_MIN;
  const explanationUnsafe = !explanationShort && explanationIsUnsafe(normalized);
  const reasonMissing = action === 'REDUCE' && reason === '';
  const amountCents = (() => {
    try {
      const cents = parseEurosToCents(amountText.trim(), locale);
      return cents > 0 && cents <= outstandingCents ? cents : null;
    } catch (error) {
      if (error instanceof MoneyParseError) return null;
      throw error;
    }
  })();
  const amountWrong = action === 'REDUCE' && amountCents === null;
  const dateWrong = action === 'EXTEND' && !(dueOn >= minDay && dueOn <= maxDay);
  // Una deuda con factura sin emitir solo se puede dejar de reclamar: rebajarla pide su rectificativa (el servidor lo vuelve a comprobar).
  // Lo reclamado tras un contracargo con la tasa de PAYCOMET se rebaja aunque su factura aún no se haya emitido: el libro deshace la tasa y el reintento factura solo lo que quede.
  const needsInvoice = action === 'REDUCE' && invoiced && origin !== 'CHARGEBACK_CLAIM' && reason !== '' && reason !== 'UNPAID_WRITE_OFF';
  const invoiceMissing = needsInvoice && !hasInvoice;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (action === null) return;
    if (explanationShort || explanationUnsafe || reasonMissing || amountWrong || dateWrong || invoiceMissing) {
      setShowErrors(true);
      // El foco va al primer campo con error, en el orden del formulario (como el motor de reglas): quien usa un lector de pantalla oye qué corregir.
      const first = reasonMissing || invoiceMissing ? 'reason' : amountWrong ? 'amount' : dateWrong ? 'due' : 'explanation';
      focusPainted(() => document.getElementById(`${id}-${first}`));
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const adjustment =
          action === 'REDUCE'
            ? { action, reason, amountCents, expectedOutstandingCents: outstandingCents, explanation: normalized }
             : action === 'EXTEND' ? { action, dueOn, explanation: normalized } : { action, explanation: normalized };
        const response = await adjustEntityDebtAction({ debtId, adjustment });
        setResult(response);
        if (response.status === 'DONE') {
          const done = response.outcome.rectificationNumber ? t('done.REDUCE_RECTIFIED', { reference, number: response.outcome.rectificationNumber }) : t(`done.${response.outcome.action}`, { reference });
          toast({ tone: 'success', title: done });
          // El formulario vuelve a empezar: un segundo clic no repite el cambio (otra rebaja igual) ni deja elegida una acción que ya no se ofrece.
          setAction(null);
          setReason('');
          setAmountText('');
          setDueOn('');
          setExplanation('');
          setShowErrors(false);
          router.refresh();
          // El formulario puede desaparecer al recargar (deuda saldada): el foco vuelve al título de la página.
          focusPainted(() => document.getElementById('debts-title'));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  const explanationError = showErrors && (explanationShort || explanationUnsafe);
  const reasonHint =
    action === 'REDUCE' && reason !== ''
      ? reason === 'UNPAID_WRITE_OFF'
        ? 'hintWriteOff'
        : !invoiced
          ? origin === 'CHARGEBACK_CLAIM'
            ? 'hintReduceClaim'
            : 'hintReducePenalty'
          : origin === 'CHARGEBACK_CLAIM'
            ? 'hintReduceClaimFee'
            : hasInvoice
              ? 'hintReduceInvoice'
              : 'hintReduceNoInvoice'
      : null;
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3" aria-label={t('label', { reference })} data-testid={`debt-adjust-${debtId}`}>
      <fieldset className="flex flex-col gap-2">
        <legend className="font-bold text-varsity-navy">{t('question')}</legend>
        {actions.map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-3 py-1">
            <input type="radio" name={`${id}-action`} className="mt-0.5 size-5 shrink-0" checked={action === value} onChange={() => setAction(value)} data-testid={`debt-action-${debtId}-${value}`} />
            <span className="flex flex-col">
              <span className="font-semibold">{t(`actions.${value}`)}</span>
              <span className="text-sm text-ink-soft">{t(`hints.${value}`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {action === 'REDUCE' ? (
        <div className="mobile-stack grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-reason`} className="font-bold text-varsity-navy">
              {t('reason')}
            </label>
            <select
              id={`${id}-reason`}
              className="min-h-12 w-full rounded-xl border-2 border-varsity-navy bg-white px-4 text-base aria-invalid:border-red-700"
              value={reason}
              aria-invalid={showErrors && (reasonMissing || invoiceMissing) ? true : undefined}
              aria-describedby={`${reasonHint ? `${id}-reason-hint` : ''}${showErrors && (reasonMissing || invoiceMissing) ? ` ${id}-reason-error` : ''}`.trim() || undefined}
              onChange={(event) => setReason((DEBT_ADJUST_REASONS as readonly string[]).includes(event.target.value) ? (event.target.value as DebtAdjustReason) : '')}
              data-testid={`debt-reason-${debtId}`}
            >
              <option value="">{t('reasonChoose')}</option>
              {DEBT_ADJUST_REASONS.map((value) => (
                <option key={value} value={value}>
                  {tReasons(value)}
                </option>
              ))}
            </select>
            {reasonHint ? (
              <p id={`${id}-reason-hint`} className="text-sm text-ink-soft">
                {t(reasonHint)}
              </p>
            ) : null}
            {showErrors && (reasonMissing || invoiceMissing) ? (
              <p id={`${id}-reason-error`} role="alert" className="text-sm font-semibold text-red-800">
                {reasonMissing ? t('reasonMissing') : t('result.INVOICE_UNAVAILABLE')}
              </p>
            ) : null}
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-amount`} className="font-bold text-varsity-navy">
              {t('amount')}
            </label>
            <input
              id={`${id}-amount`}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              className="min-h-12 w-full rounded-xl border-2 border-varsity-navy bg-white px-4 text-base tabular-nums aria-invalid:border-red-700"
              value={amountText}
              aria-invalid={showErrors && amountWrong ? true : undefined}
              aria-describedby={`${id}-amount-hint${showErrors && amountWrong ? ` ${id}-amount-error` : ''}`}
              onChange={(event) => setAmountText(event.target.value)}
              data-testid={`debt-amount-${debtId}`}
            />
            <p id={`${id}-amount-hint`} className="text-sm text-ink-soft">
              {t('amountHint', { max: formatCents(outstandingCents, locale) })}
            </p>
            {showErrors && amountWrong ? (
              <p id={`${id}-amount-error`} role="alert" className="text-sm font-semibold text-red-800">
                {t('amountWrong', { max: formatCents(outstandingCents, locale) })}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {action === 'EXTEND' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-due`} className="font-bold text-varsity-navy">
            {t('dueOn')}
          </label>
          <input
            id={`${id}-due`}
            type="date"
            min={minDay}
            max={maxDay}
            className="min-h-12 w-full max-w-xs rounded-xl border-2 border-varsity-navy bg-white px-4 text-base aria-invalid:border-red-700"
            value={dueOn}
            aria-invalid={showErrors && dateWrong ? true : undefined}
            aria-describedby={`${id}-due-hint${showErrors && dateWrong ? ` ${id}-due-error` : ''}`}
            onChange={(event) => setDueOn(event.target.value)}
            data-testid={`debt-due-on-${debtId}`}
          />
          <p id={`${id}-due-hint`} className="text-sm text-ink-soft">
            {t('dueOnHint')}
          </p>
          {showErrors && dateWrong ? (
            <p id={`${id}-due-error`} role="alert" className="text-sm font-semibold text-red-800">
              {t('result.DATE_NOT_LATER')}
            </p>
          ) : null}
        </div>
      ) : null}
      {action !== null ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-explanation`} className="font-bold text-varsity-navy">
            {t('explanation')}
          </label>
          <textarea
            id={`${id}-explanation`}
            className="min-h-28 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
            maxLength={CHARGEBACK_EXPLANATION_MAX}
            value={explanation}
            aria-invalid={explanationError ? true : undefined}
            aria-describedby={`${id}-explanation-hint${explanationError ? ` ${id}-explanation-error` : ''}`}
            onChange={(event) => setExplanation(event.target.value)}
            data-testid={`debt-explanation-${debtId}`}
          />
          <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
            {t('explanationHint')}
          </p>
          {explanationError ? (
            <p id={`${id}-explanation-error`} role="alert" className="text-sm font-semibold text-red-800">
              {explanationShort ? t('explanationShort', { min: CHARGEBACK_EXPLANATION_MIN }) : t('explanationUnsafe')}
            </p>
          ) : null}
        </div>
      ) : null}
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={action === null || pending} data-testid={`debt-submit-${debtId}`}>
        {pending ? t('sending') : t('submit')}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('result.FAILED')}
        </p>
      ) : result && result.status !== 'DONE' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid={`debt-result-error-${debtId}`}>
          {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
          {result.status === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin/deudas') } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
          {result.status === 'REJECTED' && (result.reason === 'SETTLED' || result.reason === 'STALE' || result.reason === 'NOT_FOUND' || result.reason === 'NOT_BLOCKING') ? (
            <>
              {' '}
              <button type="button" onClick={() => router.refresh()} className="inline-flex min-h-11 items-center font-bold underline">
                {t('reload')}
              </button>
            </>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
