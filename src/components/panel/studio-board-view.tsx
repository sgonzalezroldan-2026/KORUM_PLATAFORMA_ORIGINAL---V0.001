'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { formatBps, formatCents } from '@/core/finance/money';
import type { ResizedBoard } from '@/core/studio/resized-board';
import type { BudgetBoard, StudioBoard, StudioContext, TicketingBoard } from '@/core/studio/studio-board';
import { isLocale } from '@/i18n/routing';
import { formatLastDay } from '@/lib/format-last-day';
import { Row } from './studio-board-row';
import { VoucherRows } from './studio-voucher-rows';

/**
 * Pizarra TCO del Estudio (`st-tco-budget-panel` y `st-tco-ticketing-panel` del prototipo): la auditoría interna de la entidad, al céntimo. Es la misma
 * pizarra que calcula el servidor (`calculateStudioBudgetTCO`); aquí solo se pinta. Una línea con importe `0` enseña solo `0,00 €`, sin texto de estado
 * (Regla 02 §2). Zona de dinero: azul marino, `tabular-nums` y `Plus Jakarta Sans`. Una campaña rehecha por votación (Sprint 4.4b) enseña sus cifras guardadas
 * (`ResizedRows`): su meta ya no sale de la fórmula y el exento o el «resto sujeto a tramo» no la explicarían.
 */

function BudgetRows({ board, context, contingencyBps, gatewayCovered }: { board: BudgetBoard; context: StudioContext; contingencyBps: number; gatewayCovered: boolean }) {
  const t = useTranslations('panel.studio.board');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const money = (cents: number) => formatCents(cents, locale);
  const medal = board.medalExemptCents > 0 && context.medalRank >= 1 && context.medalRank <= 3 ? t(`medal.${context.medalRank}`) : null;
  const detail = board.gatewayDetail;
  const subtotal = board.netCents + board.bracketFeeCents + board.maintFeeCents;

  return (
    <div className="flex flex-col gap-2.5">
      <Row label={t('base')} value={money(board.baseCents)} />
      <Row label={t('contingency', { pct: formatBps(contingencyBps, locale) })} value={`+\u00a0${money(board.contingencyCents)}`} />
      <div className="border-t border-slate-600 pt-2">
        <Row label={t('net')} value={money(board.netCents)} tone="total" />
      </div>
      <div className="flex flex-col gap-2 rounded-2xl border border-slate-600 bg-slate-900/60 p-3.5" data-testid="studio-tco-lines">
        <p className="text-xs font-extrabold uppercase text-slate-300">{t('internalTitle')}</p>
        <Row label={t('line1')} value={t('atZero', { amount: money(board.defaultExemptCents) })} tone="emerald" />
        <Row
          label={t('line2')}
          value={medal ? t('atZeroMedal', { amount: money(board.medalExemptCents), medal, saved: money(board.medalSavedCents) }) : money(board.medalExemptCents)}
          tone="gold"
          phrase={medal !== null}
        />
        {/* Exención por recomendación (Sprint 5.25e, decisión 84): su propia línea, solo si la entidad tiene alguna; sin ella, la pizarra no cambia. */}
        {board.referralExemptCents > 0 || (!board.stored && (context.referralExemptAvailableCents ?? 0) > 0) ? (
          <Row
            label={t('lineReferral')}
            value={
              board.referralSavedCents > 0
                ? t('atZeroReferral', { amount: money(board.referralExemptCents), saved: money(board.referralSavedCents) })
                : board.referralExemptCents > 0
                  ? t('atZero', { amount: money(board.referralExemptCents) })
                  : money(0)
            }
            tone="emerald"
            phrase={board.referralExemptCents > 0}
          />
        ) : null}
        {board.categoryExempt ? (
          <>
            <Row label={t('line3Exempt')} value={money(0)} />
            {gatewayCovered ? null : (
              <p className="text-xs leading-snug text-emerald-200" data-testid="studio-exempt-gateway-note">
                {t('exemptGatewayNote')}
              </p>
            )}
          </>
        ) : (
          <Row label={t('line3', { taxable: money(board.taxableCents), rate: formatBps(board.rateBps, locale) })} value={money(board.bracketFeeCents)} />
        )}
        {board.exemptCapCents !== null && board.exemptCapCents !== undefined && context.exemptCap ? (
          <p className="text-xs leading-snug text-amber-100" data-testid="studio-exempt-cap">
            {context.exemptCap.maxBps < 10_000
              ? t('exemptCap', {
                  cap: money(board.exemptCapCents),
                  pct: formatBps(context.exemptCap.maxBps, locale),
                  amount: money(context.exemptCap.maxCents),
                  left: money(board.exemptLeftoverCents ?? 0)
                })
              : t('exemptCapAmountOnly', { cap: money(board.exemptCapCents), left: money(board.exemptLeftoverCents ?? 0) })}
          </p>
        ) : null}
        {(context.exemptionLots ?? []).length === 0 && context.exemptionLots !== undefined && !board.categoryExempt && context.exemptRemainingCents + context.medalGrantAvailableCents + (context.referralExemptAvailableCents ?? 0) === 0 ? (
          <p className="text-xs leading-snug text-slate-300" data-testid="studio-exemption-none">
            {t('exemptNone')}
          </p>
        ) : null}
        {(context.exemptionLots ?? []).length > 0 && !board.categoryExempt ? (
          <ul className="flex flex-col gap-0.5 text-xs leading-snug text-slate-300" data-testid="studio-exemption-parts">
            {(context.exemptionLots ?? []).map((lot) => (
              <li key={`${lot.kind}-${lot.lastDay}-${lot.remainingCents}`}>{t('exemptPart', { part: lot.kind, amount: money(lot.remainingCents), date: formatLastDay(lot.lastDay, locale) })}</li>
            ))}
          </ul>
        ) : null}
        <Row label={t('line4')} value={money(board.maintFeeCents)} tone="sky" />
        <div className="flex flex-col gap-1 border-t border-slate-600 pt-2">
          <Row label={t(board.gatewayVatOnTop ? 'line5VatOnTop' : 'line5')} value={money(board.gatewayFeeCents)} />
          {gatewayCovered ? (
            <p className="text-xs leading-snug text-emerald-200" data-testid="studio-gateway-covered">
              {t('gatewayCoveredNote')}
            </p>
          ) : null}
          {detail ? (
            <p className="text-xs leading-snug text-slate-300" data-testid="studio-gateway-formula">
              {t('gatewayFormula', {
                pct: formatBps(context.gateway.pctBps, locale),
                subtotal: money(subtotal),
                variable: money(detail.variableCents),
                count: detail.estTransactions,
                ticket: money(context.donationTicketCents),
                fixed: money(context.gateway.fixedCents),
                fixedTotal: money(detail.fixedCents),
                rounding: money(detail.roundingCents),
                vat: money(detail.vatCents),
                net: money(board.netCents),
                fee: money(board.bracketFeeCents),
                maint: money(board.maintFeeCents),
                gateway: money(board.gatewayFeeCents),
                goal: money(board.goalCents)
              })}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Cifras de una campaña rehecha por votación, tal como están guardadas: proyecto + comisiones (+ redondeo) = meta nueva, al céntimo. Si KORUM asume la
 * pasarela se enseña aparte y no entra en la suma. «Para el proyecto al liquidar» solo sale si la campaña se va a liquidar o ya se liquidó (`settles`): una
 * que se está devolviendo no paga nada a la entidad.
 */
function ResizedRows({ board, contingencyBps, settles }: { board: ResizedBoard; contingencyBps: number; settles: boolean }) {
  const t = useTranslations('panel.studio.resized');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const money = (cents: number) => formatCents(cents, locale);
  const parts = [board.projectCents, board.bracketFeeCents, board.maintFeeCents, ...(board.gatewayAbsorbed ? [] : [board.gatewayFeeCents]), ...(board.roundingCents > 0 ? [board.roundingCents] : [])];

  return (
    <div className="flex flex-col gap-2.5">
      <Row label={t('originalGoal')} value={money(board.originalGoalCents)} />
      <Row label={t('provider')} value={money(board.costMatCents)} />
      <Row label={t('installation')} value={money(board.costInstCents)} />
      <Row label={t('contingency', { pct: formatBps(contingencyBps, locale) })} value={`+\u00a0${money(board.contingencyCents)}`} />
      <div className="border-t border-slate-600 pt-2">
        <Row label={t('project')} value={money(board.projectCents)} tone="total" />
      </div>
      <div className="flex flex-col gap-2 rounded-2xl border border-slate-600 bg-slate-900/60 p-3.5" data-testid="studio-tco-lines">
        <p className="text-xs font-extrabold uppercase text-slate-300">{t('feesTitle')}</p>
        <Row label={t('bracket')} value={money(board.bracketFeeCents)} />
        <Row label={t('maint')} value={money(board.maintFeeCents)} tone="sky" />
        <Row label={t(board.gatewayAbsorbed ? 'gatewayAbsorbed' : 'gateway')} value={money(board.gatewayFeeCents)} />
        {board.roundingCents > 0 ? <Row label={t('rounding')} value={money(board.roundingCents)} tone="emerald" /> : null}
        <p className="border-t border-slate-600 pt-2 text-xs leading-snug text-slate-300" data-testid="studio-resized-sum">
          {t('sum', { parts: parts.map(money).join(' + '), goal: money(board.goalCents) })}
        </p>
      </div>
      {settles ? (
        <div data-testid="studio-resized-entity">
          <Row label={t(board.roundingCents > 0 ? 'entity' : 'entitySame')} value={money(board.entityCents)} tone="emerald" />
        </div>
      ) : null}
    </div>
  );
}

function TicketingRows({ board, mode }: { board: TicketingBoard; mode: 'ADD' | 'INC' }) {
  const t = useTranslations('panel.studio.board');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const money = (cents: number) => formatCents(cents, locale);
  return (
    <div className="flex flex-col gap-2.5">
      <Row label={t('ticketGross')} value={money(board.grossCents)} />
      <div className="flex flex-col gap-2 rounded-2xl border border-slate-600 bg-slate-900/60 p-3.5" data-testid="studio-tco-lines">
        <p className="text-xs font-extrabold uppercase text-sky-300">{t('ticketModelTitle')}</p>
        <Row label={t('ticketDigitalFee')} value={t(mode === 'ADD' ? 'perUnitAdd' : 'perUnitInc', { amount: money(board.digitalFeeUnitCents) })} tone="emerald" phrase />
        <Row label={t(board.isGatewayCovered ? 'ticketGateway' : 'ticketGatewayNotCovered')} value={money(board.totalGatewayCostCents)} />
        <Row label={t('ticketMaint')} value={money(board.maintFeeCents)} tone="sky" />
      </div>
      <div className="border-t border-slate-600 pt-2">
        <Row label={t('ticketNet')} value={money(board.netCents)} tone="total" />
        <p className="mt-1.5 text-xs text-slate-300" data-testid="studio-ticket-net-note">
          {t('ticketNetNote')}
        </p>
      </div>
      {board.maintShortfallCents > 0 ? (
        <p role="status" className="rounded-xl bg-amber-100 p-2.5 text-xs font-semibold text-amber-950">
          {t('maintShortfall', { amount: money(board.maintShortfallCents) })}
        </p>
      ) : null}
      {!board.isGatewayCovered ? (
        <p role="status" className="rounded-xl bg-amber-100 p-2.5 text-xs font-semibold text-amber-950">
          {/* La cifra en positivo: lo que falta por entrada (revisión de experiencia del 5.18b). El bloqueo y el enlace a KORUM van en «Para publicar falta». */}
          {board.marginPerTicketCents < 0 ? t('gatewayNotCovered', { amount: money(-board.marginPerTicketCents) }) : t('gatewayNotCoveredZero')}
        </p>
      ) : null}
    </div>
  );
}

export interface StudioBoardViewProps {
  board: StudioBoard;
  context: StudioContext;
  contingencyBps: number;
  ticketFeeMode: 'ADD' | 'INC';
  /** Pie con el botón de guardar y publicar. */
  footer?: ReactNode;
  /** Campaña rehecha por votación: sus cifras guardadas sustituyen a la pizarra calculada. */
  resized?: ResizedBoard | null;
  /** La campaña rehecha se liquida o ya se liquidó (conseguida o cerrada): se enseña lo que recibe el proyecto. */
  resizedSettles?: boolean;
  /** La pasarela de esta campaña ya publicada está cubierta (`absorbsGatewayCostByKorum`): no sale de la meta ni se resta a la entidad. */
  gatewayCovered?: boolean;
  /** Meta máxima que aplica a la entidad (Sprint 5.18b): se enseña junto a la meta mientras la campaña se prepara. `null`: sin límite o ya publicada. */
  goalCapCents?: number | null;
}

export function StudioBoardView({ board, context, contingencyBps, ticketFeeMode, footer, resized = null, resizedSettles = false, gatewayCovered = false, goalCapCents = null }: StudioBoardViewProps) {
  const t = useTranslations('panel.studio.board');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const badge = resized
    ? t('badgeResized')
    : board.kind === 'VOUCHER' ? t('badgeVouchers') : board.kind === 'TICKETING' ? t('badgeTicketing') : board.categoryExempt ? t('badgeExempt') : board.rateBps > 0 || board.bracketFeeCents > 0 ? t('badgeBracket', { rate: formatBps(board.rateBps, locale) }) : t('badgeExact');

  return (
    <aside aria-label={t('label')} className="korum-trust-vault flex flex-col justify-between gap-5 rounded-3xl bg-varsity-navy p-5 font-corp text-white sm:p-6" data-testid="studio-board">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-600 pb-3">
          <h2 className="text-xs font-extrabold uppercase text-amber-300">{t('title')}</h2>
          <span className="rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-xs font-bold text-emerald-200" data-testid="studio-badge">
            {badge}
          </span>
        </div>
        {resized ? (
          <ResizedRows board={resized} contingencyBps={contingencyBps} settles={resizedSettles} />
        ) : board.kind === 'BUDGET' ? (
          <BudgetRows board={board} context={context} contingencyBps={contingencyBps} gatewayCovered={gatewayCovered} />
        ) : board.kind === 'VOUCHER' ? (
          <VoucherRows board={board} mode={ticketFeeMode} />
        ) : (
          <TicketingRows board={board} mode={ticketFeeMode} />
        )}
      </div>
      <div className="flex flex-col gap-3 border-t border-slate-600 pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-xs font-bold uppercase text-slate-200">{t(resized ? 'goalLabelResized' : board.kind === 'BUDGET' ? 'goalLabel' : board.kind === 'VOUCHER' ? 'goalLabelVouchers' : 'goalLabelTicketing')}</span>
          <span className="font-corp text-2xl font-extrabold tabular-nums text-amber-400" data-testid="studio-goal">
            {formatCents(resized ? resized.goalCents : board.goalCents, locale)}
          </span>
        </div>
        {goalCapCents !== null && !resized ? (
          <p className={`text-xs font-semibold ${board.goalCents > goalCapCents ? 'text-amber-300' : 'text-slate-300'}`} data-testid="studio-goal-cap">
            {t('goalCap', { cap: formatCents(goalCapCents, locale) })}
          </p>
        ) : null}
        {footer}
      </div>
    </aside>
  );
}
