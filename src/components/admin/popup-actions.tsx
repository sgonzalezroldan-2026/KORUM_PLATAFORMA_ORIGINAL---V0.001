'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, useTransition } from 'react';
import { fixTariffAction, setSelfBoostAction, type BoostActionResult, type FixActionResult } from '@/app/[locale]/(superadmin)/admin/actions';
import { formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import type { InitiativePopupView } from '@/services/admin/initiative-popup';
import { useFocusPainted } from '@/lib/use-focus-painted';

const BUTTON = 'min-h-11 rounded-xl px-4 font-bold disabled:opacity-60';
const PRIMARY = `${BUTTON} bg-varsity-navy text-white hover:bg-varsity-navy-deep`;
const OUTLINE = `${BUTTON} border-2 border-varsity-navy text-varsity-navy hover:bg-varsity-navy/5`;
const DATE = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

/** Resultado que no es «hecho»: lo dice con texto; si caducó el segundo factor, enlaza a pasarlo otra vez. */
function ActionProblem({ status, scope }: { status: string | null; scope: 'boost' | 'fix' }) {
  const t = useTranslations('admin.popup');
  const locale = useLocale() as Locale;
  if (status === null) return null;
  return (
    <p role="alert" className="text-sm font-semibold text-red-900" data-testid="popup-problem">
      {t(`${scope}.problem.${status}`)}
      {status === 'REAUTH_REQUIRED' ? (
        <>
          {' '}
          <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin') } }} className="inline-flex min-h-11 items-center underline">
            {t('reauthLink')}
          </Link>
        </>
      ) : null}
    </p>
  );
}

/**
 * Auto-Impulso (Sprint 5.21, decisiones 81 y 239): armarlo o desarmarlo **en silencio**. Armarlo no mueve dinero: al cerrar la campaña en su fecha, si falta algo y
 * cabe en el tope, KORUM la completa con una bonificación comercial sobre su comisión y se avisa como una sorpresa. Armar pide dos pasos (elegir y confirmar);
 * desarmar, uno. Lo que cabe se lee del tope y de lo que falta ahora; el servidor lo vuelve a comprobar con la fila bloqueada.
 */
export function SelfBoostPanel({ view, onDone, onStale }: { view: InitiativePopupView; onDone: (message: string) => void; onStale: () => void }) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('admin.popup.boost');
  const format = useFormatter();
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const groupId = useId();
  const confirmTitle = useRef<HTMLParagraphElement>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const { boost } = view;
  const cap = formatCents(boost.capCents, locale);
  const gap = formatCents(boost.gapCents, locale);

  const run = (armed: boolean) =>
    startTransition(async () => {
      setProblem(null);
      let outcome: BoostActionResult;
      try {
        outcome = await setSelfBoostAction({ initiativeId: view.row.id, armed });
      } catch {
        setProblem('FAILED');
        return;
      }
      // La confirmación se cierra al instante: hasta que llega la recarga no puede pulsarse otra vez.
      setConfirming(false);
      if (outcome.status === 'ARMED' || outcome.status === 'DISARMED') {
        onDone(t(outcome.status === 'ARMED' ? 'armedDone' : 'disarmedDone', { cap: formatCents(outcome.capCents, locale) }));
        return;
      }
      setProblem(outcome.status);
      // La campaña cambió (otra persona lo armó, ya no recauda, la suspendieron): se recarga la ficha para enseñar lo de ahora.
      if (outcome.status === 'NOT_ALLOWED' || outcome.status === 'NO_ROOM') onStale();
      focusPainted(() => actionButton.current);
    });

  return (
    <section aria-labelledby={`${groupId}-title`} className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-emerald bg-emerald-50 p-4 text-emerald-950" data-testid="boost-panel">
      <h3 id={`${groupId}-title`} className="font-corp text-lg font-extrabold">
        <span aria-hidden="true">{'💎 '}</span>
        {view.row.isProfitableSelfBoost ? t('titleProfitable') : t('title')}
      </h3>
      {boost.appliedCents > 0 ? (
        <p data-testid="boost-applied">{t('applied', { amount: formatCents(boost.appliedCents, locale), date: boost.appliedAt ? format.dateTime(new Date(boost.appliedAt), DATE) : '' })}</p>
      ) : (
        <>
          <p className="text-sm">{t('explain')}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="font-semibold">{t('cap')}</dt>
            <dd className="font-corp tabular-nums" data-testid="boost-cap">
              {cap}
            </dd>
            <dt className="font-semibold">{t('gap')}</dt>
            <dd className="font-corp tabular-nums" data-testid="boost-gap">
              {gap}
            </dd>
          </dl>
          {boost.gapCents > boost.capCents ? (
            <p className="text-sm font-semibold" data-testid="boost-over-cap">
              {t('overCap')}
            </p>
          ) : null}
          {boost.armedAt !== null ? (
            <p className="font-semibold" data-testid="boost-armed">
              {t('armedSince', { date: format.dateTime(new Date(boost.armedAt), DATE) })}
            </p>
          ) : null}
        </>
      )}
      {boost.canDisarm ? (
        <button ref={actionButton} type="button" onClick={() => run(false)} disabled={pending} className={`${OUTLINE} self-start`} data-testid="boost-disarm">
          {pending ? t('running') : t('disarm')}
        </button>
      ) : confirming ? (
        <div role="group" aria-label={t('confirmTitle')} className="flex flex-col gap-2 rounded-xl border-2 border-varsity-navy bg-white p-3 text-ink">
          <p ref={confirmTitle} tabIndex={-1} className="font-bold text-varsity-navy outline-offset-2">
            {t('confirmTitle')}
          </p>
          <p>{t('confirmText', { cap })}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => run(true)} disabled={pending} className={PRIMARY} data-testid="boost-confirm">
              {pending ? t('running') : t('confirm')}
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
                focusPainted(() => actionButton.current);
              }}
              disabled={pending}
              className={OUTLINE}
            >
              {t('cancel')}
            </button>
          </div>
        </div>
      ) : boost.canArm ? (
        <button
          ref={actionButton}
          type="button"
          onClick={() => {
            setConfirming(true);
            // El botón se sustituye por la confirmación: el foco pasa a su título para que no caiga al documento.
            focusPainted(() => confirmTitle.current);
          }}
          className={`${PRIMARY} self-start`}
          data-testid="boost-start"
        >
          {t('start')}
        </button>
      ) : null}
      <ActionProblem status={problem} scope="boost" />
    </section>
  );
}

/** «Corregir tarifas en 1 clic»: solo lo que no se prometió (decisión del promotor, 2026-11-11). */
export function TariffFixPanel({ view, onDone }: { view: InitiativePopupView; onDone: (message: string) => void }) {
  const t = useTranslations('admin.popup.fix');
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const fix = view.fix;
  if (!fix) return null;

  const run = () =>
    startTransition(async () => {
      setProblem(null);
      let outcome: FixActionResult;
      try {
        outcome = await fixTariffAction({ initiativeId: view.row.id });
      } catch {
        setProblem('FAILED');
        return;
      }
      if (outcome.status === 'FIXED') {
        onDone(t('done'));
        return;
      }
      setProblem(outcome.status);
    });

  return (
    <div className="flex flex-col gap-2" data-testid="fix-panel">
      {fix.available ? (
        <button type="button" onClick={run} disabled={pending} className={`${PRIMARY} self-start`} data-testid="fix-tariff">
          {pending ? t('running') : t('button')}
        </button>
      ) : null}
      <p className="text-sm">{fix.available ? t('explainAvailable') : fix.publishedLeftUntouched ? t('explainPublished') : t('explainNothing')}</p>
      {fix.available && fix.publishedLeftUntouched ? <p className="text-sm">{t('explainPublished')}</p> : null}
      <ActionProblem status={problem} scope="fix" />
    </div>
  );
}
