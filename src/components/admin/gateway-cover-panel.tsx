'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { setGatewayCoverAction, type GatewayCoverActionResult } from '@/app/[locale]/(superadmin)/admin/actions';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN } from '@/core/finance/chargeback-review-rules';
import { formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';
import type { PopupGatewayCover } from '@/services/admin/initiative-popup';

const BUTTON = 'min-h-11 rounded-xl px-4 font-bold disabled:opacity-60';
const PRIMARY = `${BUTTON} bg-varsity-navy text-white hover:bg-varsity-navy-deep`;
const OUTLINE = `${BUTTON} border-2 border-varsity-navy text-varsity-navy hover:bg-varsity-navy/5`;
const DATE = { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Madrid' } as const;

/**
 * «KORUM cubre la pasarela» en la ficha de una campaña de la consola (Sprint 5.20a2, decisión 174). Dice quién paga la pasarela y, mientras se puede (recaudando o
 * conseguida y sin liquidación pedida), deja ponerlo o quitarlo con una explicación que llega a la entidad. La meta y las cuatro líneas del desglose público no cambian. Pide el segundo
 * factor reciente; si la marca cambió mientras tanto, el servidor no hace nada y lo dice.
 */
export function GatewayCoverPanel({ initiativeId, cover, onDone }: { initiativeId: number; cover: PopupGatewayCover; onDone: (message: string, tone?: 'success' | 'warning') => void }) {
  const t = useTranslations('admin.popup.gatewayCover');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const format = useFormatter();
  const id = useId();
  const focusPainted = useFocusPainted();
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<GatewayCoverActionResult['status'] | 'FAILED' | null>(null);
  const [pending, startTransition] = useTransition();
  const line = formatCents(cover.lineCents, locale);
  const cost = formatCents(cover.costCents, locale);
  const length = [...note.trim()].length;
  const noteOk = length >= CHARGEBACK_EXPLANATION_MIN && length <= CHARGEBACK_EXPLANATION_MAX;

  const run = () => {
    if (!noteOk) {
      setProblem('INVALID');
      focusPainted(() => document.getElementById(`${id}-note`));
      return;
    }
    startTransition(async () => {
      setProblem(null);
      let outcome: GatewayCoverActionResult;
      try {
        outcome = await setGatewayCoverAction({ initiativeId, cover: !cover.covered, expectedCovered: cover.covered, note });
      } catch {
        setProblem('FAILED');
        return;
      }
      if (outcome.status === 'DONE' || outcome.status === 'UNCHANGED') {
        onDone(t(cover.covered ? 'doneUncovered' : 'doneCovered'));
        return;
      }
      // Otra persona la cambió: el pop-up se recarga con la marca de ahora y lo dice, para que se revise antes de volver a cambiarla.
      if (outcome.status === 'STALE') {
        onDone(t('problem.STALE'), 'warning');
        return;
      }
      setProblem(outcome.status);
    });
  };

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-emerald/40 p-4" data-testid="gateway-cover-panel">
      <h3 id={`${id}-title`} className="font-corp text-base font-extrabold text-varsity-navy">
        {t('title')}
      </h3>
      <p className="text-sm" data-testid="gateway-cover-status">
        {!cover.settles
          ? t('statusNoPayout')
          : !cover.lineInGoal
          ? t('statusLegacy', { line, cost })
          : cover.covered
          ? t('statusCovered', { line, cost, date: cover.coveredAt ? format.dateTime(new Date(cover.coveredAt), DATE) : '—' })
          : t('statusRetained', { line })}
      </p>
      {cover.available ? (
        <>
          <p className="text-sm text-ink-soft">{t(cover.covered ? 'explainUncover' : 'explainCover', { line, cost })}</p>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-note`} className="text-sm font-semibold text-ink-soft">
              {t('noteLabel')}
            </label>
            <textarea
              id={`${id}-note`}
              value={note}
              rows={3}
              maxLength={CHARGEBACK_EXPLANATION_MAX * 2}
              disabled={pending}
              aria-invalid={problem === 'INVALID'}
              aria-describedby={`${id}-hint${problem === 'INVALID' ? ` ${id}-problem` : ''}`}
              onChange={(event) => {
                setNote(event.target.value);
                // El aviso de explicación corta se quita al corregirla, como en los formularios hermanos: no se queda en rojo hasta el siguiente envío.
                if (problem === 'INVALID') setProblem(null);
              }}
              className="min-h-11 w-full rounded-lg border-2 border-varsity-navy/30 bg-white p-3 text-base"
              data-testid="gateway-cover-note"
            />
            <p id={`${id}-hint`} className="text-xs text-ink-soft">
              {t('noteHint', { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX, count: length })}
            </p>
          </div>
          <button type="button" onClick={run} disabled={pending} className={`${cover.covered ? OUTLINE : PRIMARY} self-start`} data-testid="gateway-cover-toggle">
            {pending ? t('running') : t(cover.covered ? 'uncover' : 'cover')}
          </button>
        </>
      ) : cover.settles ? (
        <p className="text-sm text-ink-soft" data-testid="gateway-cover-locked">
          {t(cover.lineInGoal ? 'locked' : 'lockedLegacy')}
        </p>
      ) : null}
      {problem ? (
        <p id={`${id}-problem`} role="alert" className="text-sm font-semibold text-red-900" data-testid="gateway-cover-problem">
          {t(`problem.${problem}`, { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX })}
          {problem === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin') } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}
