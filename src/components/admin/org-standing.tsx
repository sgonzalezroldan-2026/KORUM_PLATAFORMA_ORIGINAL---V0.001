'use client';

import { useFormatter } from 'next-intl';
import { useId, useState } from 'react';
import { decideSuspendedFundsAction, liftSuspensionAction, releaseSuspendedFundAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { CurrencyText } from '@/components/ui/currency-text';
import { operationalPhase } from '@/core/entity/standing-rules';
import type { OrgStandingView, PendingFundsRow } from '@/services/admin/org-standing-data';
import { ActionOutcome, FIELD, OUTLINE, PRIMARY, useEntityAction } from './entity-action';
import { BlockedCopyForm, CancelClosureButton, ClosureForm, SuspendForm } from './org-standing-forms';

/**
 * La baja operativa en la ficha 360º: con algo pendiente, espera a quedar a 0; ya a 0, los 30 días empiezan en la próxima pasada de la tarea diaria, salvo si
 * la baja la pidió la entidad y sigue suspendida entera (decisión 104): entonces esperan a que el Super-Admin levante la suspensión. Qué la hace esperar: la deuda o
 * los contracargos, otra cosa sin ellos (Sprint 5.20c3c, N89), la suspensión o nada (avanza en la próxima pasada).
 */
const operationalKey = (exit: NonNullable<OrgStandingView['exit']>, entitySuspended: boolean) =>
  operationalPhase({ needsAcknowledgement: exit.debtCents > 0 || exit.openCases > 0, clear: exit.clear, origin: exit.origin, entitySuspended });

/**
 * Bloque «Suspensión y cierre» de la ficha 360º (Sprint 5.10d; condiciones para entidades §15.2). Enseña lo que está activo (con el motivo, los hechos y si la
 * página está oculta), deja levantarlo, decidir el dinero de lo suspendido (devolverlo o dejar que la entidad lo liquide, según lo que cada campaña admite), dejar
 * liquidar su Fondo de actividades, anunciar o anular el cierre y, con la entidad ya cerrada, abrir su copia bloqueada y entregar su Modelo 182.
 */
export function OrgStanding({ organizationId, orgSlug, standing, copyOpen, model182 }: { organizationId: string; orgSlug: string; standing: OrgStandingView; copyOpen: boolean; model182: React.ReactNode }) {
  const { t } = useEntityAction();
  const format = useFormatter();
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeZone: 'Europe/Madrid' });
  const entitySuspension = standing.suspensions.find((suspension) => suspension.initiative === null) ?? null;
  const suspendedInitiatives = new Set(standing.suspensions.flatMap((suspension) => (suspension.initiative ? [suspension.initiative.id] : [])));
  const closureOpen = standing.exit?.origin === 'KORUM_CLOSURE' && (standing.exit.status === 'NOTICE' || standing.exit.status === 'WINDING_DOWN');

  if (standing.closedAt) {
    return (
      <div className="flex flex-col gap-3" data-testid="standing-closed" data-slug={orgSlug}>
        <p className="font-semibold">{t('standing.closedOn', { date: date(standing.closedAt) })}</p>
        <BlockedCopyForm organizationId={organizationId} />
        {copyOpen ? (
          <div className="flex flex-col gap-2 border-t-2 border-varsity-navy/10 pt-3" data-testid="standing-blocked-open">
            <p className="text-sm font-semibold">{t('standing.blocked.openNow')}</p>
            {model182}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="org-standing">
      {standing.suspensions.length === 0 ? <p className="text-sm text-ink-soft">{t('standing.none')}</p> : null}
      {standing.suspensions.map((suspension) => (
        <article key={suspension.id} className="flex flex-col gap-2 rounded-xl border-2 border-red-800/30 bg-red-50 p-3 text-red-950" data-testid="standing-suspension" data-scope={suspension.initiative ? 'INITIATIVE' : 'ENTITY'}>
          <p className="font-corp font-extrabold">{suspension.initiative ? t('standing.activeInitiative', { title: suspension.initiative.title }) : t('standing.activeEntity')}</p>
          <dl className="grid gap-1 text-sm">
            <div>
              <dt className="inline font-semibold">{t('standing.fields.reason')}</dt> <dd className="inline">{t(`standing.reasons.${suspension.reason}`)}</dd>
            </div>
            <div>
              <dt className="inline font-semibold">{t('standing.fields.since')}</dt> <dd className="inline">{date(suspension.createdAt)}</dd>
            </div>
            {suspension.correctionDeadline ? (
              <div>
                <dt className="inline font-semibold">{t('standing.fields.deadline')}</dt> <dd className="inline">{date(suspension.correctionDeadline)}</dd>
              </div>
            ) : null}
            <div>
              <dt className="inline font-semibold">{t('standing.fields.public')}</dt> <dd className="inline">{t(suspension.hidesPublic ? 'standing.public.hidden' : 'standing.public.visible')}</dd>
            </div>
          </dl>
          <p className="wrap-break-word whitespace-pre-line text-sm">{suspension.facts}</p>
          {suspension.decisions.map((decision) => (
            <p key={decision.initiativeId} className="text-sm">
              {t(`standing.funds.decided.${decision.choice}`, { id: decision.initiativeId, date: date(decision.decidedAt) })}
              {decision.automatic ? ` ${t('standing.funds.automatic')}` : ''}
            </p>
          ))}
          {suspension.pendingFunds.map((row) => (
            <FundsDecision key={row.initiativeId} suspensionId={suspension.id} row={row} />
          ))}
          {suspension.fund && suspension.fund.cents > 0 ? <FundRelease suspensionId={suspension.id} cents={suspension.fund.cents} released={suspension.fund.released} /> : null}
          <LiftForm suspensionId={suspension.id} />
        </article>
      ))}

      {standing.exit ? (
        <div className="flex flex-col gap-2 rounded-xl border-2 border-varsity-navy/20 p-3" data-testid="standing-exit" data-status={standing.exit.status} data-origin={standing.exit.origin}>
          <p className="font-semibold">{t(`standing.exit.${standing.exit.origin}`, { date: date(standing.exit.requestedAt) })}</p>
          <p className="text-sm">
            {t(`standing.exit.status.${standing.exit.operational ? operationalKey(standing.exit, entitySuspension !== null) : standing.exit.status}`, { effective: standing.exit.closureEffectiveAt ? date(standing.exit.closureEffectiveAt) : '', until: standing.exit.downloadEndsAt ? date(standing.exit.downloadEndsAt) : '' })}
          </p>
          {standing.exit.held ? (
            <p className="text-sm font-semibold" data-testid="standing-exit-held">
              {t('standing.exit.held')}
            </p>
          ) : null}
          {standing.exit.debtCents > 0 ? (
            <p className="text-sm font-semibold" data-testid="standing-exit-debt">
              {t('standing.exit.debt')} <CurrencyText cents={standing.exit.debtCents} />
            </p>
          ) : null}
          {standing.exit.openCases > 0 ? (
            <p className="text-sm font-semibold" data-testid="standing-exit-cases">
              {t('standing.exit.cases', { count: standing.exit.openCases })}
            </p>
          ) : null}
          {standing.exit.operational || standing.exit.status === 'DOWNLOAD_WINDOW' ? (
            <>
              {standing.exit.paymentsInFlight > 0 ? (
                <p className="text-sm" data-testid="standing-exit-in-flight">
                  {t('standing.exit.reasons.inFlight')}
                </p>
              ) : null}
              {standing.exit.chargesPending > 0 ? (
                <p className="text-sm" data-testid="standing-exit-charge">
                  {t('standing.exit.reasons.charge')}
                </p>
              ) : null}
              {standing.exit.pendingMoney ? (
                <p className="text-sm" data-testid="standing-exit-money">
                  {t('standing.exit.reasons.money')}
                </p>
              ) : null}
            </>
          ) : null}
          {closureOpen ? <CancelClosureButton organizationId={organizationId} /> : null}
        </div>
      ) : null}

      {/* Con otra clave al suspender la entidad entera: el selector de alcance vuelve a empezar y no se queda con una opción que ya no está (revisión de experiencia del 5.10d). */}
      <SuspendForm
        key={entitySuspension ? 'entity-suspended' : 'free'}
        organizationId={organizationId}
        initiatives={standing.liveInitiatives.filter((initiative) => !suspendedInitiatives.has(initiative.id))}
        entitySuspended={entitySuspension !== null}
      />
      {entitySuspension && !standing.exit ? <ClosureForm organizationId={organizationId} reason={entitySuspension.reason} /> : null}
    </div>
  );
}

function FundsDecision({ suspensionId, row }: { suspensionId: number; row: PendingFundsRow }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  const id = useId();
  const choices = [...(row.canRefund ? (['REFUND'] as const) : []), ...(row.canRelease ? (['RELEASE'] as const) : [])];
  const [choice, setChoice] = useState<'REFUND' | 'RELEASE'>(choices[0] ?? 'REFUND');
  const [confirmed, setConfirmed] = useState(false);
  if (row.daysSinceFirstCharge === null) {
    return (
      <p className="border-t border-red-800/20 pt-2 text-sm" data-testid="standing-funds-none">
        {t('standing.funds.noMoney', { title: row.title })}
      </p>
    );
  }
  if (choices.length === 0) {
    return (
      <p className="border-t border-red-800/20 pt-2 text-sm" data-testid="standing-funds-stuck">
        {t('standing.funds.nothing', { title: row.title })}
      </p>
    );
  }
  return (
    <form
      className="flex flex-col gap-2 border-t border-red-800/20 pt-2"
      data-testid="standing-funds"
      onSubmit={(event) => {
        event.preventDefault();
        run(() => decideSuspendedFundsAction({ suspensionId, initiativeId: row.initiativeId, choice }), t(`standing.funds.done.${choice}`));
      }}
    >
      <p className="text-sm font-semibold">
        {t('standing.funds.row', { title: row.title, days: row.daysSinceFirstCharge })}
      </p>
      {row.autoRefundDue ? (
        <p className="text-sm font-semibold" data-testid="standing-funds-due">
          {t('standing.funds.autoRefundDue')}
        </p>
      ) : null}
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-choice`}>
        {t('standing.funds.choice')}
        <select id={`${id}-choice`} className={FIELD} value={choice} onChange={(event) => setChoice(event.target.value as 'REFUND' | 'RELEASE')} data-testid="standing-funds-choice">
          {choices.map((value) => (
            <option key={value} value={value}>
              {t(`standing.funds.${value}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex min-h-11 items-start gap-2 text-sm">
        <input id={`${id}-confirm`} type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="korum-check korum-check-start" data-testid="standing-funds-confirm" />
        <span>{t('standing.funds.confirm')}</span>
      </label>
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="submit" className={`${PRIMARY} w-fit`} disabled={pending || !confirmed} aria-describedby={confirmed ? undefined : `${id}-needs`} data-testid="standing-funds-submit">
        {t('standing.funds.submit')}
      </button>
      {confirmed ? null : (
        <p id={`${id}-needs`} className="text-xs text-red-900">
          {t('standing.needsConfirm')}
        </p>
      )}
    </form>
  );
}

function FundRelease({ suspensionId, cents, released }: { suspensionId: number; cents: number; released: boolean }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  const id = useId();
  const [confirmed, setConfirmed] = useState(false);
  if (released) {
    return (
      <p className="border-t border-red-800/20 pt-2 text-sm" data-testid="standing-fund-released">
        {t('standing.fund.released')}
      </p>
    );
  }
  return (
    <form
      className="flex flex-col gap-2 border-t border-red-800/20 pt-2"
      data-testid="standing-fund"
      onSubmit={(event) => {
        event.preventDefault();
        run(() => releaseSuspendedFundAction({ suspensionId }), t('standing.fund.done'));
      }}
    >
      <p className="text-sm font-semibold">
        {t('standing.fund.title')} <CurrencyText cents={cents} />
      </p>
      <p className="text-sm">{t('standing.fund.help')}</p>
      <label className="flex min-h-11 items-start gap-2 text-sm">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="korum-check korum-check-start" data-testid="standing-fund-confirm" />
        <span>{t('standing.fund.confirm')}</span>
      </label>
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="submit" className={`${OUTLINE} w-fit bg-white`} disabled={pending || !confirmed} aria-describedby={confirmed ? undefined : `${id}-needs`} data-testid="standing-fund-submit">
        {t('standing.fund.submit')}
      </button>
      {confirmed ? null : (
        <p id={`${id}-needs`} className="text-xs text-red-900">
          {t('standing.needsConfirm')}
        </p>
      )}
    </form>
  );
}

function LiftForm({ suspensionId }: { suspensionId: number }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  const id = useId();
  const [note, setNote] = useState('');
  return (
    <form
      className="flex flex-col gap-2 border-t border-red-800/20 pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        run(() => liftSuspensionAction({ suspensionId, note }), t('standing.lift.done'));
      }}
    >
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-note`}>
        {t('standing.lift.note')}
        <input id={`${id}-note`} className={FIELD} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} data-testid="standing-lift-note" />
      </label>
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="submit" className={`${OUTLINE} w-fit bg-white`} disabled={pending} data-testid="standing-lift">
        {t('standing.lift.submit')}
      </button>
    </form>
  );
}
