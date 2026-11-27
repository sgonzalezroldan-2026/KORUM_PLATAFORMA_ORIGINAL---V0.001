'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, useTransition, type FormEvent } from 'react';
import { cancelWithdrawalAction, lookupWithdrawalAction, type WithdrawalCancelResult, type WithdrawalLookupResult } from '@/app/[locale]/(superadmin)/admin/soporte/actions';
import { useMoney } from '@/components/portal/use-money';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { FIELD, OUTLINE, PRIMARY } from './entity-action';

/**
 * «Desistimiento de Mi Hucha por email» en la bandeja de soporte (Sprint 5.15, decisión 107). Casi nunca se usará: la persona cancela con un clic. Cuando escribe
 * para desistir, el Super-Admin busca sus aportaciones vivas por su email, elige la que pide y el día en que llegó el email, y confirma. Si ese día está dentro de
 * los 14 días desde el primer pago, se devuelve la gestión; la donación sigue en su campaña. Pide el segundo factor reciente.
 */

type Found = Extract<WithdrawalLookupResult, { status: 'FOUND' }>['pledges'][number];

const madridToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export function PledgeWithdrawalTool() {
  const t = useTranslations('admin.support.withdrawal');
  const locale = useLocale() as Locale;
  const money = useMoney();
  const format = useFormatter();
  // Un día `AAAA-MM-DD` con el formato del idioma (Regla 03 §7); a mediodía UTC, que es ese mismo día en España.
  const dayText = (day: string) => format.dateTime(new Date(`${day}T12:00:00Z`), { dateStyle: 'medium', timeZone: 'Europe/Madrid' });
  const focusPainted = useFocusPainted();
  const id = useId();
  const [pending, startTransition] = useTransition();
  const [email, setEmail] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  // El email con el que se buscó: la cancelación solo vale para una aportación de esa persona.
  const [searched, setSearched] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const [day, setDay] = useState(madridToday);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const [done, setDone] = useState<Extract<WithdrawalCancelResult, { status: 'CANCELLED' }> | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLParagraphElement>(null);

  const search = (event: FormEvent) => {
    event.preventDefault();
    setProblem(null);
    setReauth(false);
    setDone(null);
    setConfirming(false);
    startTransition(async () => {
      const result = await lookupWithdrawalAction({ email: email.trim() });
      if (result.status === 'REAUTH_REQUIRED') setReauth(true);
      else if (result.status === 'INVALID') setProblem(t('error.INVALID'));
      else {
        setSearched(email.trim());
        setFound(result.pledges);
        setSelected(result.pledges.length === 1 ? (result.pledges[0]?.id ?? null) : null);
      }
      focusPainted(() => resultRef.current);
    });
  };

  const cancel = () => {
    if (selected === null) return;
    setConfirming(false);
    startTransition(async () => {
      const result = await cancelWithdrawalAction({ pledgeId: selected, email: searched, day });
      if (result.status === 'REAUTH_REQUIRED') setReauth(true);
      else if (result.status === 'CANCELLED') {
        setDone(result);
        setFound((previous) => previous?.filter((pledge) => pledge.id !== selected) ?? null);
        setSelected(null);
      } else setProblem(t(`error.${result.status}`));
      focusPainted(() => resultRef.current);
    });
  };

  return (
    <div className="flex flex-col gap-3" data-testid="pledge-withdrawal">
      <p className="text-sm text-ink-soft">{t('explain')}</p>
      <form onSubmit={search} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex grow flex-col gap-1">
          <label htmlFor={`${id}-email`} className="text-sm font-semibold text-ink-soft">
            {t('email')}
          </label>
          <input id={`${id}-email`} type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} className={FIELD} data-testid="withdrawal-email" />
        </div>
        <button type="submit" disabled={pending || email.trim().length < 6} className={`${PRIMARY} self-start`} data-testid="withdrawal-search">
          {t('search')}
        </button>
      </form>

      <div ref={resultRef} tabIndex={-1} className="flex flex-col gap-3 outline-offset-4" aria-live="polite">
        {found !== null && found.length === 0 && !done ? <p className="text-ink-soft">{t('none')}</p> : null}
        {found !== null && found.length > 0 ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 font-bold text-varsity-navy">{t('pick')}</legend>
            {found.map((pledge) => (
              <label key={pledge.id} className="flex min-h-11 items-start gap-3 rounded-xl border-2 border-varsity-navy/15 bg-white p-3">
                <input type="radio" name={`${id}-pledge`} checked={selected === pledge.id} onChange={() => setSelected(pledge.id)} className="mt-1 size-5" data-testid="withdrawal-pledge" />
                <span className="text-sm">
                  <strong>{pledge.organization}</strong>
                  {' · '}
                  {t('amount', { amount: money(pledge.monthlyAmountCents), fee: money(pledge.feePerMonthCents) })}
                  <br />
                  {pledge.activatedDay && pledge.lastWithdrawalDay ? t('window', { from: dayText(pledge.activatedDay), to: dayText(pledge.lastWithdrawalDay) }) : t('notStarted')}
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {selected !== null ? (
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-day`} className="text-sm font-semibold text-ink-soft">
              {t('day')}
            </label>
            <input id={`${id}-day`} type="date" value={day} max={madridToday()} onChange={(event) => setDay(event.target.value)} className={`${FIELD} sm:max-w-56`} data-testid="withdrawal-day" />
            <button
              type="button"
              disabled={pending || day === ''}
              onClick={() => {
                setConfirming(true);
                focusPainted(() => confirmRef.current);
              }}
              className={`${PRIMARY} self-start`}
              data-testid="withdrawal-continue"
            >
              {t('continue')}
            </button>
          </div>
        ) : null}
        {confirming ? (
          <div role="group" aria-label={t('confirmTitle')} className="flex flex-col gap-2 rounded-xl border-2 border-varsity-navy bg-white p-3" data-testid="withdrawal-confirm">
            <p ref={confirmRef} tabIndex={-1} className="font-bold text-varsity-navy outline-offset-2">
              {t('confirmTitle')}
            </p>
            <p>{t('confirmText', { day: dayText(day) })}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={PRIMARY} onClick={cancel} data-testid="withdrawal-confirm-yes">
                {t('confirmYes')}
              </button>
              <button type="button" className={OUTLINE} onClick={() => setConfirming(false)}>
                {t('confirmBack')}
              </button>
            </div>
          </div>
        ) : null}
        {done ? (
          <p role="status" className="rounded-xl bg-emerald-50 p-3 font-semibold text-emerald-950" data-testid="withdrawal-done">
            {done.feeRefundCents > 0 ? t('doneRefund', { fee: money(done.feeRefundCents) }) : t(done.withinWindow ? 'doneNothing' : 'doneOutside')}
            {done.chargesAfterRequest > 0 ? ` ${t('chargesAfter', { count: done.chargesAfterRequest })}` : ''}
          </p>
        ) : null}
        {problem ? (
          <p role="alert" className="text-sm font-semibold text-red-900">
            {problem}
          </p>
        ) : null}
        {reauth ? (
          <p role="alert" className="text-sm font-semibold text-red-900">
            {t('error.REAUTH_REQUIRED')}{' '}
            <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin/soporte') } }} className="inline-flex min-h-11 items-center underline">
              {t('reauthLink')}
            </Link>
          </p>
        ) : null}
      </div>
    </div>
  );
}
