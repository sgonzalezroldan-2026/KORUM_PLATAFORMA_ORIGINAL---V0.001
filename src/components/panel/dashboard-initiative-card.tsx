'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { ProgressBar } from '@/components/portal/progress-bar';
import { Icon } from '@/components/ui/icon';
import type { IconName } from '@/components/ui/icon-paths';
import { StatusBadge } from '@/components/ui/status-badge';
import { StepTrack } from '@/components/ui/step-track';
import { TIMELINE_STEPS, hasPublicPage, progressPercent, timelineStates, type DashboardInitiative } from '@/core/panel/dashboard';
import { formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { CLOSING_FORMAT } from '@/lib/closing-format';
import { EarlyCloseButton } from './early-close-button';

type ActionKey = 'edit' | 'view' | 'poster' | 'settle' | 'public' | 'decide' | 'vote' | 'refund';

/**
 * Tarjeta de una iniciativa en la línea de estados del cuadro de mandos (Sprint 4.1; propuesta C, Sprint 5.28, entrega 4): franja arena con el
 * formato, la hucha `WLT-ESC-XXX` y el estado; el título con su porcentaje; la barra en oro con lo recaudado y `💛 X aportaciones`; los avisos
 * (pagos cerrados, revisión al 0 %, meta superada); la pista de los seis pasos con su nombre y la fase actual explicada; y las acciones como botones
 * con icono. Cada acción enseña un nombre corto y lleva en su nombre accesible el título de la iniciativa (`aria-label`, que contiene el texto visible:
 * WCAG 2.5.3), porque hay una tarjeta por iniciativa y los lectores de pantalla las listan juntas.
 */
export function DashboardInitiativeCard({ orgSlug, item, canCloseEarly, onClosed }: { orgSlug: string; item: DashboardInitiative; canCloseEarly: boolean; onClosed: () => void }) {
  const t = useTranslations('panel.dashboard');
  const format = useFormatter();
  const current = useLocale();
  const money = (cents: number) => formatCents(cents, isLocale(current) ? current : 'es');
  const states = timelineStates(item.stepIndex);
  const currentStep = TIMELINE_STEPS[Math.min(Math.max(item.stepIndex, 0), TIMELINE_STEPS.length - 1)]!;
  const percent = progressPercent(item.raisedCents, item.goalCents);
  // Una campaña con presupuesto que superó su meta sigue recaudando hasta su fecha; quien firma puede cerrarla ya para liquidar (decisión 68).
  const surpassed = item.status === 'FUNDRAISING' && item.format === 'BUDGET' && item.goalCents > 0 && item.raisedCents >= item.goalCents;
  const closing = format.dateTime(new Date(item.closesAt), CLOSING_FORMAT);

  const action = (key: ActionKey, label: string, href: string, icon: IconName, options: { testId?: string; primary?: boolean } = {}) => (
    <Link href={href} aria-label={label} className={options.primary ? 'korum-btn-navy text-sm' : 'korum-btn-outline text-sm'} data-testid={options.testId}>
      <Icon name={icon} size={18} />
      {t(`card.action.${key}`)}
    </Link>
  );

  return (
    <li className="korum-card flex flex-col overflow-hidden p-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-varsity-line bg-varsity-sand px-4 py-2.5 sm:px-5">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-extrabold uppercase tracking-[0.12em] text-varsity-navy">{t(item.format === 'TICKETING' ? 'card.formatTicketing' : 'card.formatBudget')}</span>
          <span className="font-mono text-ink-soft">{t('card.hucha', { id: item.walletEscrowId })}</span>
        </p>
        <StatusBadge status={item.status} />
      </div>

      <div className="flex flex-col gap-3 px-4 pt-4 pb-5 sm:px-5">
        <div className="flex items-start justify-between gap-3">
          <h3 className="min-w-0 font-corp text-lg font-extrabold leading-snug text-varsity-navy wrap-break-word">{item.title}</h3>
          <p aria-hidden="true" className="shrink-0 font-corp text-2xl font-extrabold tabular-nums text-varsity-navy">
            {percent}
            <span className="ms-0.5 text-sm">{'%'}</span>
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <ProgressBar pct={percent} label={t('card.progress', { title: item.title, percent })} />
          <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
            <span className="font-corp font-extrabold tabular-nums text-varsity-navy">{t('card.raised', { raised: money(item.raisedCents), goal: money(item.goalCents) })}</span>
            <span className="text-ink-soft">{t('card.contributions', { count: item.totalContributions })}</span>
          </p>
          {item.status === 'FUNDRAISING' && !item.paymentsClosed ? <p className="text-sm text-ink-soft">{t('card.closes', { date: closing })}</p> : null}
          {item.paymentsClosed ? (
            <p className="flex items-start gap-1.5 text-sm font-bold text-amber-950" data-testid={`payments-closed-${item.id}`}>
              <Icon name="clock" size={16} className="mt-0.5 shrink-0" />
              {t('card.paymentsClosed', { date: closing })}
            </p>
          ) : null}
          {item.exemptReview ? (
            <p className={`flex items-start gap-1.5 text-sm font-bold ${item.exemptReview.state === 'REJECTED' ? 'text-red-900' : 'text-amber-950'}`} data-testid={`exempt-review-${item.id}`}>
              <Icon name={item.exemptReview.state === 'PENDING' ? 'clock' : item.exemptReview.state === 'REJECTED' ? 'arrowLeft' : 'alert'} size={16} className="mt-0.5 shrink-0" />
              {item.exemptReview.state === 'PENDING'
                ? t('card.exemptPending', { date: format.dateTime(new Date(item.exemptReview.deadlineIso), CLOSING_FORMAT) })
                : t(item.exemptReview.state === 'REJECTED' ? 'card.exemptRejected' : item.exemptReview.automatic ? 'card.exemptNotPublishedAuto' : 'card.exemptNotPublished')}
            </p>
          ) : null}
          {surpassed && !item.paymentsClosed ? (
            <p className="flex items-start gap-1.5 text-sm font-bold text-emerald-900" data-testid={`goal-surpassed-${item.id}`}>
              <Icon name="star" size={16} className="mt-0.5 shrink-0" />
              {t('card.surpassed', { date: closing })}
            </p>
          ) : null}
        </div>

        <StepTrack
          label={t('timeline.stepsLabel', { title: item.title })}
          steps={TIMELINE_STEPS.map((step, index) => ({
            key: step,
            name: t(`stepName.${step}`),
            spoken: `${t(`steps.${step}`)} (${t(`stepState.${states[index]!}`)})`,
            tip: t(`stepTip.${step}`),
            state: states[index]!
          }))}
        />
        <p className="text-sm text-ink-soft">{t('timeline.now', { step: t(`steps.${currentStep}`), hint: surpassed ? t('stepTip.surpassed') : t(`stepTip.${currentStep}`) })}</p>

        <div className="flex flex-wrap gap-2">
          {item.status === 'GOAL_REACHED' ? action('settle', t('card.settle', { title: item.title }), `/panel/${orgSlug}/liquidaciones`, 'banknote', { testId: `settle-${item.id}`, primary: true }) : null}
          {surpassed && canCloseEarly && !item.paymentsClosed ? <EarlyCloseButton orgSlug={orgSlug} initiativeId={item.id} title={item.title} onClosed={onClosed} /> : null}
          {item.status === 'EXPIRED' || item.status === 'RESIZE_VOTING' || item.status === 'REFUNDING'
            ? action(
                item.status === 'EXPIRED' ? 'decide' : item.status === 'RESIZE_VOTING' ? 'vote' : 'refund',
                t(item.status === 'EXPIRED' ? 'card.decideExpired' : item.status === 'RESIZE_VOTING' ? 'card.followVote' : 'card.followRefund', { title: item.title }),
                `/panel/${orgSlug}/vencidas`,
                item.status === 'EXPIRED' ? 'clock' : item.status === 'RESIZE_VOTING' ? 'checkSquare' : 'repeat',
                { testId: `expired-${item.id}`, primary: item.status === 'EXPIRED' }
              )
            : null}
          {item.status === 'BUDGETING' || item.status === 'FUNDRAISING'
            ? action('edit', t('card.editInStudio', { title: item.title }), `/panel/${orgSlug}/estudio?iniciativa=${item.id}`, 'pen', { testId: `edit-in-studio-${item.id}` })
            : action('view', t('card.viewInStudio', { title: item.title }), `/panel/${orgSlug}/estudio?iniciativa=${item.id}`, 'pen', { testId: `edit-in-studio-${item.id}` })}
          {item.status === 'FUNDRAISING' ? action('poster', t('card.poster', { title: item.title }), `/panel/${orgSlug}/estudio/${item.id}/cartel`, 'qr') : null}
          {hasPublicPage(item.status) ? action('public', t('card.viewPublic', { title: item.title }), `/${orgSlug}/iniciativas/${item.id}`, 'externalLink') : null}
        </div>
      </div>
    </li>
  );
}
