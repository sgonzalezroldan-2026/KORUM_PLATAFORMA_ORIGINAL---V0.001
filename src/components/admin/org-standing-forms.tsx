'use client';

import { useId, useState } from 'react';
import { announceClosureAction, cancelClosureAction, openBlockedCopyAction, suspendEntityAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { addDays, BLOCKED_COPY_PURPOSES, reasonFitsScope, SUSPENSION_REASONS, suspensionHidesPublic, FACTS_MAX, FACTS_MIN, CLOSURE_SHORT_NOTICES, shortNoticeFits, type SuspensionReason } from '@/core/entity/standing-rules';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { ActionOutcome, FIELD, OUTLINE, PRIMARY, useEntityAction } from './entity-action';

/**
 * Formularios del bloque «Suspensión y cierre» de la ficha 360º (Sprint 5.10d): suspender, anunciar o anular el cierre y abrir la copia bloqueada. Cada uno pide
 * marcar que se ha comprobado lo que se hace; el servidor lo vuelve a validar todo y exige el segundo factor reciente.
 */

export function SuspendForm({ organizationId, initiatives, entitySuspended }: { organizationId: string; initiatives: Array<{ id: number; title: string }>; entitySuspended: boolean }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  const id = useId();
  const [scope, setScope] = useState(entitySuspended ? (initiatives[0] ? String(initiatives[0].id) : '') : '');
  const [reason, setReason] = useState<SuspensionReason | ''>('KYB_DOCUMENTS');
  const [facts, setFacts] = useState('');
  const [deadline, setDeadline] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const factsOk = facts.trim().length >= FACTS_MIN && facts.trim().length <= FACTS_MAX;
  // El alcance que se ve y se envía: el elegido si sigue en la lista (tras suspender una campaña, esa ya no está y la lista vuelve a la primera opción).
  const scopes = [...(entitySuspended ? [] : ['']), ...initiatives.map((initiative) => String(initiative.id))];
  const effectiveScope = scopes.includes(scope) ? scope : (scopes[0] ?? '');
  // El motivo, solo si cabe en ese alcance: la deuda vencida suspende solo a toda la entidad. Si no cabe, hay que elegir otro (nunca se cambia sin decirlo).
  const effectiveReason = reason !== '' && reasonFitsScope(reason, effectiveScope === '') ? reason : '';
  const ready = confirmed && factsOk && effectiveReason !== '';
  // El plazo, entre mañana y un año (el servidor lo vuelve a comprobar).
  const today = new Date();
  const minDay = madridIsoDate(addDays(today, 1));
  const maxDay = madridIsoDate(addDays(today, 365));
  if (entitySuspended && initiatives.length === 0) return null;

  return (
    <form
      className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3"
      data-testid="standing-suspend-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (effectiveReason === '') return;
        run(() => suspendEntityAction({ organizationId, initiativeId: effectiveScope, reason: effectiveReason, facts, correctionDeadline: deadline }), t('standing.suspend.done'), () => {
          setFacts('');
          setDeadline('');
          setConfirmed(false);
        });
      }}
    >
      <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('standing.suspend.title')}</h3>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-scope`}>
        {t('standing.suspend.scope')}
        <select
          id={`${id}-scope`}
          className={FIELD}
          value={effectiveScope}
          onChange={(event) => {
            setScope(event.target.value);
            // La deuda vencida solo suspende a toda la entidad: al elegir una campaña, ese motivo deja de estar en la lista y hay que elegir otro.
            if (reason !== '' && !reasonFitsScope(reason, event.target.value === '')) setReason('');
          }}
          data-testid="standing-scope"
        >
          {entitySuspended ? null : <option value="">{t('standing.suspend.scopeEntity')}</option>}
          {initiatives.map((initiative) => (
            <option key={initiative.id} value={String(initiative.id)}>
              {t('standing.suspend.scopeInitiative', { title: initiative.title })}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-reason`}>
        {t('standing.suspend.reason')}
        <select
          id={`${id}-reason`}
          className={FIELD}
          value={effectiveReason}
          onChange={(event) => setReason(event.target.value as SuspensionReason)}
          aria-invalid={effectiveReason === ''}
          data-testid="standing-reason"
          aria-describedby={`${id}-visibility`}
        >
          {effectiveReason === '' ? (
            <option value="" disabled>
              {t('standing.suspend.reasonPick')}
            </option>
          ) : null}
          {SUSPENSION_REASONS.filter((value) => reasonFitsScope(value, effectiveScope === '')).map((value) => (
            <option key={value} value={value}>
              {t(`standing.reasons.${value}`)}
            </option>
          ))}
        </select>
      </label>
      <p id={`${id}-visibility`} className={effectiveReason === '' ? 'text-sm font-semibold text-varsity-navy' : 'text-sm text-ink-soft'} aria-live="polite" data-testid="standing-visibility">
        {effectiveReason === '' ? t('standing.suspend.reasonReset') : t(suspensionHidesPublic(effectiveReason) ? 'standing.suspend.hides' : 'standing.suspend.keeps')}
      </p>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-facts`}>
        {t('standing.suspend.facts')}
        <textarea id={`${id}-facts`} className={`${FIELD} min-h-28 py-2`} maxLength={FACTS_MAX} value={facts} onChange={(event) => setFacts(event.target.value)} aria-describedby={`${id}-facts-hint`} data-testid="standing-facts" />
      </label>
      <p id={`${id}-facts-hint`} className="text-sm text-ink-soft">
        {t('standing.suspend.factsHint', { min: FACTS_MIN, max: FACTS_MAX })}
      </p>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-deadline`}>
        {t('standing.suspend.deadline')}
        <input id={`${id}-deadline`} type="date" min={minDay} max={maxDay} className={FIELD} value={deadline} onChange={(event) => setDeadline(event.target.value)} data-testid="standing-deadline" />
      </label>
      <label className="flex min-h-11 items-start gap-2 text-sm">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="korum-check korum-check-start" data-testid="standing-suspend-confirm" />
        <span>{t('standing.suspend.confirm')}</span>
      </label>
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="submit" className={`${PRIMARY} w-fit`} disabled={pending || !ready} aria-describedby={ready ? undefined : `${id}-needs`} data-testid="standing-suspend-submit">
        {t('standing.suspend.submit')}
      </button>
      {ready ? null : (
        <p id={`${id}-needs`} className="text-xs text-ink-soft">
          {t('standing.suspend.needs')}
        </p>
      )}
    </form>
  );
}

export function ClosureForm({ organizationId, reason }: { organizationId: string; reason: SuspensionReason }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  const id = useId();
  const [shortNotice, setShortNotice] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const allowed = CLOSURE_SHORT_NOTICES.filter((value) => shortNoticeFits(reason, value));
  return (
    <form
      className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3"
      data-testid="standing-closure-form"
      onSubmit={(event) => {
        event.preventDefault();
        run(() => announceClosureAction({ organizationId, shortNotice, confirm: true }), t('standing.closure.done'), () => setConfirmed(false));
      }}
    >
      <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('standing.closure.title')}</h3>
      <p className="text-sm text-ink-soft">{t('standing.closure.intro')}</p>
      {allowed.length > 0 ? (
        <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-short`}>
          {t('standing.closure.notice')}
          <select id={`${id}-short`} className={FIELD} value={shortNotice} onChange={(event) => setShortNotice(event.target.value)} data-testid="standing-short-notice">
            <option value="">{t('standing.closure.notice30')}</option>
            {allowed.map((value) => (
              <option key={value} value={value}>
                {t(`standing.shortNotice.${value}`)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label className="flex min-h-11 items-start gap-2 text-sm">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="korum-check korum-check-start" data-testid="standing-closure-confirm" />
        <span>{t('standing.closure.confirm')}</span>
      </label>
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="submit" className={`${PRIMARY} w-fit`} disabled={pending || !confirmed} aria-describedby={confirmed ? undefined : `${id}-needs`} data-testid="standing-closure-submit">
        {t('standing.closure.submit')}
      </button>
      {confirmed ? null : (
        <p id={`${id}-needs`} className="text-xs text-ink-soft">
          {t('standing.needsConfirm')}
        </p>
      )}
    </form>
  );
}

export function CancelClosureButton({ organizationId }: { organizationId: string }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  return (
    <div className="flex flex-col gap-2">
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="button" className={`${OUTLINE} w-fit`} disabled={pending} onClick={() => run(() => cancelClosureAction({ organizationId }), t('standing.closure.cancelled'))} data-testid="standing-closure-cancel">
        {t('standing.closure.cancel')}
      </button>
    </div>
  );
}

export function BlockedCopyForm({ organizationId }: { organizationId: string }) {
  const { run, pending, outcome, failed, t } = useEntityAction();
  const id = useId();
  const [purpose, setPurpose] = useState<(typeof BLOCKED_COPY_PURPOSES)[number]>('CLAIM');
  const [reference, setReference] = useState('');
  return (
    <form
      className="flex flex-col gap-3"
      data-testid="standing-blocked-copy"
      onSubmit={(event) => {
        event.preventDefault();
        run(() => openBlockedCopyAction({ organizationId, purpose, reference }), t('standing.blocked.done'));
      }}
    >
      <p className="text-sm text-ink-soft">{t('standing.blocked.intro')}</p>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-purpose`}>
        {t('standing.blocked.purpose')}
        <select id={`${id}-purpose`} className={FIELD} value={purpose} onChange={(event) => setPurpose(event.target.value as (typeof BLOCKED_COPY_PURPOSES)[number])} data-testid="standing-blocked-purpose">
          {BLOCKED_COPY_PURPOSES.map((value) => (
            <option key={value} value={value}>
              {t(`standing.blocked.${value}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-reference`}>
        {t('standing.blocked.reference')}
        <input id={`${id}-reference`} className={FIELD} maxLength={80} pattern="[A-Za-z0-9 ./_\-]+" value={reference} onChange={(event) => setReference(event.target.value)} aria-describedby={`${id}-reference-hint`} data-testid="standing-blocked-reference" />
      </label>
      <p id={`${id}-reference-hint`} className="text-sm text-ink-soft">
        {t('standing.blocked.referenceHint')}
      </p>
      <ActionOutcome outcome={outcome} failed={failed} />
      <button type="submit" className={`${OUTLINE} w-fit`} disabled={pending || reference.trim().length < 3} aria-describedby={`${id}-reference-hint`} data-testid="standing-blocked-submit">
        {t('standing.blocked.submit')}
      </button>
    </form>
  );
}
