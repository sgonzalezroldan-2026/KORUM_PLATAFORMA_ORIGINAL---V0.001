'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { discardStudioAction, publishStudioAction, saveStudioAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/estudio/actions';
import { FormAlert, primaryButton, secondaryButton } from '@/components/auth/auth-ui';
import { StudioExemptSlotsNotice } from './studio-exempt-slots-notice';
import { formatCents } from '@/core/finance/money';
import { tryResizedBudgetBoard } from '@/core/studio/resized-board';
import { computeStudioBoard, computeTicketingBoard, isVoucherDraft, publishBlockers, saveProblems, storedBudgetBoard, type PublishBlocker, type StudioContext } from '@/core/studio/studio-board';
import { computeVoucherBoard } from '@/core/studio/voucher-board';
import type { RewardPreset, StudioDraft } from '@/core/studio/studio-draft';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { StudioBoardView } from './studio-board-view';
import { StudioFields, type StudioFieldErrors, type StudioLock } from './studio-fields';
import { StudioExemptSection, type ExemptReviewView } from './studio-exempt-section';
import { StudioPublishConfirm } from './studio-publish-confirm';
import { StudioBlockerList } from './studio-blocker-list';
import { tariffTermsOf } from '@/core/studio/tariff-terms';
import { StudioPublishedNotice, StudioSubmittedNotice } from './studio-notices';
import { EMPTY_EXEMPT_PURPOSE, needsExemptReview } from '@/core/studio/exempt-review-rules';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Estudio de edición (`sch-sub-studio`, `loadInitiativeIntoStudio`, `recalcStudioTCO`, `saveInitiativeFromStudio`): el formulario a la izquierda y la
 * pizarra TCO a la derecha, recalculada en cada pulsación con las mismas funciones que usa el servidor. Una campaña en `BUDGETING` se edita entera; con la
 * campaña ya recaudando solo se tocan los campos que no mueven dinero, y una cerrada solo se mira. Publicar pide confirmación (no se deshace: reserva cupos y
 * fija presupuesto, precio y fecha) y el servidor vuelve a calcular y comprueba todo; si la meta que se aceptó ya no coincide, no publica. Un borrador se
 * puede descartar (`BUDGETING` → `CANCELLED`). Una campaña rehecha por votación (`resized`) se enseña entera en solo lectura, con sus cifras guardadas y su aviso.
 */

export interface StoredPricing {
  status: string;
  walletEscrowId: string;
  raisedCents: number;
  goalCents: number;
  maintFeeCents: number;
  defaultExemptAppliedCents: number;
  medalExemptAppliedCents: number;
  referralExemptAppliedCents: number;
  bracketRateAppliedBps: number;
  bracketFeeCents: number;
  gatewayFeeCents: number;
  /** La línea de la pasarela se publicó con su IVA encima (decisión 173). */
  gatewayVatOnTop: boolean;
  /** KORUM cubre la pasarela de esta campaña (decisión 174): al liquidar no se retiene y la recibe la entidad. */
  absorbsGatewayCostByKorum: boolean;
  /** Taquilla o venta de vales: los Gastos de gestión digital con los que se publicó (Sprint 5.18). Ya publicada, su pizarra enseña estos, no los de hoy. */
  digitalFee?: { fixedCents: number; pctBps: number } | null;
}

export interface StudioWorkbenchProps {
  orgSlug: string;
  context: StudioContext;
  initialDraft: StudioDraft;
  lock: StudioLock;
  stored: StoredPricing | null;
  rewardPresets: Record<RewardPreset, string>;
  nowIso: string;
  today: string;
  maxCloseOn: string;
  justPublished: boolean;
  /** Mensaje de WhatsApp ya compuesto en el idioma en que escribe la entidad, con el enlace en ese idioma (revisión de experiencia del 5.5b): las familias lo reciben así aunque quien firma use otro. */
  shareText?: string;
  /**
   * Campaña rehecha por votación (Sprint 4.4b): la meta con la que se publicó y la que fijó la votación (la actual puede ser menor si después un banco
   * devolvió un cobro). Su pizarra enseña las cifras guardadas y nada se edita (Sprint 5.6).
   */
  resized?: { originalGoalCents: number; votedGoalCents: number } | null;
  /** Campaña al 0 % (Sprint 5.18a3): el estado de su revisión por KORUM y el justificante. `null` en una campaña nueva o que nunca se envió. */
  exemptReview?: ExemptReviewView | null;
  /** Se acaba de enviar a revisión (`?enviada=1`). */
  justSubmitted?: boolean;
  evidenceMaxBytes?: number;
}

type Message = { tone: 'error' | 'success' | 'info'; text: string; list?: string[] } | null;

const FIELD_FOR: Partial<Record<PublishBlocker, keyof StudioFieldErrors>> = {
  TITLE_MISSING: 'title',
  INVALID_CATEGORY: 'category',
  STAGE_MISSING: 'stage',
  DESCRIPTION_MISSING: 'description',
  GOAL_ZERO: 'costMat',
  CLOSING_INVALID: 'closesOn',
  CLOSING_PAST: 'closesOn',
  CLOSING_TOO_LATE: 'closesOn',
  CLOSING_TOO_SOON_FOR_REVIEW: 'closesOn',
  TICKET_MAX_ZERO: 'ticketMax',
  TICKET_PRICE_ZERO: 'ticketPrice',
  TICKET_FEE_EXCEEDS_PRICE: 'ticketPrice',
  VOUCHER_TARGET_ZERO: 'ticketMax',
  VOUCHER_MAX_ZERO: 'ticketMax',
  VALIDITY_INVALID: 'voucherValidOn',
  VALIDITY_BEFORE_CLOSE: 'voucherValidOn',
  VALIDITY_TOO_LATE: 'voucherValidOn'
};

const VOUCHER_LIVE = new Set<PublishBlocker>(['TICKET_PRICE_ZERO', 'TICKET_FEE_EXCEEDS_PRICE', 'VOUCHER_MAX_ZERO', 'VOUCHER_TARGET_ZERO']);

const ERROR_KEYS = ['INVALID_INPUT', 'PROBLEMS', 'BLOCKED', 'NOT_EDITABLE', 'STALE_BOARD', 'QUOTA', 'NOT_PUBLISHABLE', 'TOO_MANY_DRAFTS', 'SEMANTIC_LOCK', 'IN_REVIEW', 'TARIFF_CHANGED', 'FORBIDDEN'];

/** Lo que falta del destino de una campaña al 0 %: tras el primer intento se avisa junto a su campo, en la sección del destino. */
const EXEMPT_FIELD_BLOCKERS = new Set<PublishBlocker>(['EXEMPT_PURPOSE_MISSING', 'EXEMPT_PAYEE_MISSING', 'EXEMPT_ACTIVITY_DATE_MISSING', 'EXEMPT_ACTIVITY_DATE_INVALID']);

/**
 * Aviso de «borrador guardado» de una campaña recién creada. Si Next vuelve a montar el Estudio con la campaña ya en la dirección, el aviso no puede perderse: el
 * nuevo montaje lo recoge si es de su misma campaña. Se descarta en cuanto la persona vuelve a actuar.
 */
let carriedSavedNotice: { initiativeId: number; message: Exclude<Message, null> } | null = null;

export function StudioWorkbench({ orgSlug, context, initialDraft, lock, stored, rewardPresets, nowIso, today, maxCloseOn, justPublished, shareText, resized = null, exemptReview = null, justSubmitted = false, evidenceMaxBytes = 4 * 1024 * 1024 }: StudioWorkbenchProps) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('panel.studio');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const now = useMemo(() => new Date(nowIso), [nowIso]);
  const [draft, setDraft] = useState(initialDraft);
  const [busy, setBusy] = useState<'save' | 'publish' | 'discard' | null>(null);
  const [confirming, setConfirming] = useState<'publish' | 'discard' | null>(null);
  const [attempted, setAttempted] = useState(false);
  // Compromiso de quien firma al enviar una campaña al 0 % a revisión (condiciones para entidades §6.1): se marca cada vez, en la confirmación.
  const [committed, setCommitted] = useState(false);
  // Aceptación expresa de las condiciones económicas (Sprint 5.18, decisión 87): se marca cada vez y se pierde con cualquier cambio.
  const [tariffAccepted, setTariffAccepted] = useState(false);
  const [message, setMessage] = useState<Message>(() => (carriedSavedNotice !== null && carriedSavedNotice.initiativeId === initialDraft.initiativeId ? carriedSavedNotice.message : null));
  const confirmRef = useRef<HTMLDivElement>(null);
  const publishedRef = useRef<HTMLDivElement>(null);
  const publishButton = useRef<HTMLButtonElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const editable = lock === 'NONE';
  // Al guardar por primera vez, la dirección pasa a apuntar a la campaña y Next vuelve a pedir la página al servidor: el Estudio se monta de nuevo con otra clave
  // y lo que estuviera abierto (una confirmación) desaparece. Hasta que llegue, descartar y publicar esperan; pasados 8 segundos sin que llegue, se liberan.
  const pendingSync = initialDraft.initiativeId === null && draft.initiativeId !== null;
  const [syncGaveUp, setSyncGaveUp] = useState(false);
  const syncing = pendingSync && !syncGaveUp;

  useEffect(() => {
    if (!pendingSync) return undefined;
    const timer = setTimeout(() => setSyncGaveUp(true), 8_000);
    return () => clearTimeout(timer);
  }, [pendingSync]);
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);
  useEffect(() => {
    if (justPublished) publishedRef.current?.focus();
  }, [justPublished]);

  const board = useMemo(() => {
    if (editable || !stored) return computeStudioBoard(context, draft);
    // Lo publicado conserva su tarifa (decisión 87): la pizarra de una taquilla o venta de vales ya publicada se calcula con la suya.
    const published = stored.digitalFee ? { ...context, ticketFee: stored.digitalFee, voucherFee: stored.digitalFee } : context;
    if (isVoucherDraft(draft)) return computeVoucherBoard(published, draft, stored.maintFeeCents);
    return draft.format === 'TICKETING' ? computeTicketingBoard(published, draft, stored.maintFeeCents) : storedBudgetBoard({ ...stored, costMatCents: draft.costMatCents, costInstCents: draft.costInstCents, contingencyBps: draft.contingencyBps });
  }, [context, draft, editable, stored]);
  const resizedResult = useMemo(
    () => (resized && stored && draft.format === 'BUDGET' ? tryResizedBudgetBoard({ ...stored, originalGoalCents: resized.originalGoalCents, costMatCents: draft.costMatCents, costInstCents: draft.costInstCents, contingencyBps: draft.contingencyBps }) : null),
    [resized, stored, draft.format, draft.costMatCents, draft.costInstCents, draft.contingencyBps]
  );
  const resizedBoard = resizedResult?.kind === 'OK' ? resizedResult.board : null;
  // Lo guardado no cuadra con la meta: se avisa y no se enseña ninguna pizarra (una pizarra de dinero nunca se enseña descuadrada).
  const resizedMismatch = resizedResult?.kind === 'MISMATCH';
  const reviewDone = exemptReview?.approvedReusable === true;
  const blockers = useMemo(() => (editable ? publishBlockers(context, draft, board, now, { reviewDone }) : []), [context, draft, board, now, editable, reviewDone]);
  // Campaña al 0 % (Sprint 5.18a3): al publicarla pasa por la revisión de KORUM, salvo que ya tenga una aprobación de este mismo texto.
  const exemptActive = board.kind === 'BUDGET' && needsExemptReview(draft, board);
  const reviewNeeded = editable && exemptActive && !reviewDone;
  // La sección sale en cuanto la categoría es al 0 % (aún sin presupuesto), para que la entidad sepa desde el principio lo que se le pedirá.
  const showExempt = exemptActive || (board.kind === 'BUDGET' && board.categoryExempt) || (exemptReview?.pendingDeadlineIso ?? null) !== null || (exemptReview?.last ?? null) !== null || (draft.exemptPurpose?.type ?? null) !== null;
  // En vivo solo las fechas (su error se arregla al momento); lo demás, tras el primer intento de guardar o publicar: no se grita a quien aún está escribiendo.
  const live = useMemo<PublishBlocker[]>(
    () => [
      ...saveProblems(context, draft, now).filter((problem) => problem.startsWith('CLOSING') || problem.startsWith('VALIDITY')),
      // En una venta de vales, el precio y el tope u objetivo se avisan al momento junto al campo, con el mismo criterio que la validez (revisión de experiencia del 5.14b).
      ...(isVoucherDraft(draft) ? blockers.filter((blocker) => VOUCHER_LIVE.has(blocker)) : [])
    ],
    [context, draft, now, blockers]
  );
  const terms = useMemo(() => tariffTermsOf(context, draft, board), [context, draft, board]);
  const ticketFeeUnitCents = board.kind === 'TICKETING' ? board.digitalFeeUnitCents : computeTicketingBoard(context, { ...draft, format: 'TICKETING' }).digitalFeeUnitCents;

  // El texto de cada cosa que falta. La meta máxima lleva sus cifras (Sprint 5.18b); si la pantalla aún no la conoce (la bajó el Super-Admin mientras se preparaba), un texto sin cifras.
  const blockerText = (blocker: string): string => {
    if (blocker !== 'GOAL_ABOVE_CAP') return t(`blockers.${blocker}`);
    const cap = context.goalCapCents ?? null;
    return cap !== null && board.goalCents > cap ? t('blockers.GOAL_ABOVE_CAP', { goal: formatCents(board.goalCents, locale), cap: formatCents(cap, locale) }) : t('blockers.GOAL_ABOVE_CAP_CHANGED');
  };

  const errors: StudioFieldErrors = {};
  for (const problem of editable ? (attempted ? blockers : live) : []) {
    const field = FIELD_FOR[problem];
    if (field && !errors[field]) errors[field] = blockerText(problem);
  }
  const needsKyb = blockers.includes('KYB');
  // Lo que ya tiene su aviso junto al campo no se repite en la lista del panel (que en móvil queda al final de la página).
  const blockerList = blockers.filter((blocker) => blocker !== 'KYB' && !((FIELD_FOR[blocker] || EXEMPT_FIELD_BLOCKERS.has(blocker)) && attempted));

  function change(patch: Partial<StudioDraft>) {
    setDraft((previous) => ({ ...previous, ...patch }));
    carriedSavedNotice = null;
    setMessage(null);
    setConfirming(null);
    setCommitted(false);
    setTariffAccepted(false);
  }

  function rememberInitiative(initiativeId: number) {
    if (draft.initiativeId === null) {
      setDraft((previous) => ({ ...previous, initiativeId }));
      // La campaña ya existe: la dirección apunta a ella sin volver a cargar la página (se perdería lo que aún no se guarda).
      window.history.replaceState(null, '', `${window.location.pathname}?${new URLSearchParams({ iniciativa: String(initiativeId) }).toString()}`);
    }
  }

  function errorMessage(reason: string, detail: string[]): Message {
    const key = ERROR_KEYS.includes(reason) ? reason : 'generic';
    const list = reason === 'BLOCKED' || reason === 'PROBLEMS' ? detail.map(blockerText) : undefined;
    return { tone: 'error', text: t(`errors.${key}`), ...(list ? { list } : {}) };
  }

  async function save() {
    setBusy('save');
    carriedSavedNotice = null;
    setMessage(null);
    try {
      const result = await saveStudioAction(orgSlug, draft);
      if (result.status === 'SAVED') {
        rememberInitiative(result.initiativeId);
        const saved: Exclude<Message, null> = { tone: 'success', text: t(lock === 'SOFT' ? 'saved.soft' : 'saved.draft', { goal: formatCents(result.goalCents, locale) }) };
        if (result.created) carriedSavedNotice = { initiativeId: result.initiativeId, message: saved };
        setMessage(saved);
        // Una campaña recién creada cambia la dirección con `replaceState`: refrescar la página entonces la vuelve a montar con otra clave y se perdería el aviso.
        if (!result.created) router.refresh();
      } else if (result.status === 'ERROR') {
        setAttempted(true);
        setMessage(errorMessage(result.reason, result.detail));
      }
    } finally {
      setBusy(null);
    }
  }

  async function publish() {
    setBusy('publish');
    setConfirming(null);
    carriedSavedNotice = null;
    setMessage(null);
    const wasNew = draft.initiativeId === null;
    try {
      const result = await publishStudioAction(orgSlug, { draft, expectedGoalCents: board.goalCents, tariffAccepted: true as const, expectedTerms: terms, ...(committed ? { purposeCommitment: true as const } : {}), ...(reviewNeeded && committed ? { exemptCommitment: true as const } : {}) });
      if (result.status === 'PUBLISHED') {
        router.replace(`/panel/${orgSlug}/estudio?${new URLSearchParams({ iniciativa: String(result.initiativeId), publicada: '1' }).toString()}`);
        return;
      }
      if (result.status === 'IN_REVIEW') {
        router.replace(`/panel/${orgSlug}/estudio?${new URLSearchParams({ iniciativa: String(result.initiativeId), enviada: '1' }).toString()}`);
        return;
      }
      if (result.status === 'ERROR') {
        if (result.initiativeId !== undefined) rememberInitiative(result.initiativeId);
        setAttempted(true);
        setMessage(errorMessage(result.reason, result.detail));
        // En un borrador recién creado, refrescar remontaría la página y se perdería el aviso: se abre ya la campaña guardada con su pizarra al día. Con las
        // tarifas cambiadas, igual: la pizarra nueva trae las condiciones nuevas, que hay que volver a aceptar.
        setTariffAccepted(false);
        // Con la meta máxima cambiada en el servidor (Sprint 5.18b), igual: la pantalla vuelve con el tope de ahora y lo dice con sus cifras.
        if (result.reason === 'STALE_BOARD' || result.reason === 'TARIFF_CHANGED' || (result.reason === 'BLOCKED' && result.detail.includes('GOAL_ABOVE_CAP'))) {
          if (wasNew && result.initiativeId !== undefined) router.replace(`/panel/${orgSlug}/estudio?${new URLSearchParams({ iniciativa: String(result.initiativeId) }).toString()}`);
          else router.refresh();
        }
      }
    } finally {
      setBusy(null);
    }
  }

  async function discard() {
    if (draft.initiativeId === null) return;
    setBusy('discard');
    setConfirming(null);
    try {
      const result = await discardStudioAction(orgSlug, draft.initiativeId);
      if (result.status === 'DISCARDED') router.replace(`/panel/${orgSlug}/estudio`);
      else if (result.status === 'ERROR') setMessage(errorMessage(result.reason, result.detail));
    } finally {
      setBusy(null);
    }
  }

  /** Cerrar la confirmación devuelve el foco al botón que la abrió (si no, cae al documento). */
  function cancelConfirmation() {
    const target = confirming === 'discard' ? discardButton : publishButton;
    setConfirming(null);
    focusPainted(() => target.current);
  }

  function onConfirmKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      cancelConfirmation();
    }
  }

  const canPublish = editable && blockers.length === 0 && busy === null && !syncing;
  const goal = formatCents(board.goalCents, locale);
  const fundraising = stored?.status === 'FUNDRAISING' && draft.initiativeId !== null;
  const publicHref = fundraising ? `/${orgSlug}/iniciativas/${draft.initiativeId}` : null;
  const posterHref = fundraising ? `/panel/${orgSlug}/estudio/${draft.initiativeId}/cartel` : null;
  const linkClass = 'inline-flex min-h-11 items-center font-bold underline underline-offset-4';

  const footer = (
    <div className="flex flex-col gap-3">
      {/* El aviso de guardado va aquí, junto al botón que se acaba de pulsar: en móvil el formulario queda muy por encima. */}
      {message && message.tone !== 'error' ? (
        <p role="status" className="rounded-xl bg-emerald-100 p-3 text-sm font-semibold text-emerald-950" data-testid="studio-saved">
          {message.text}
        </p>
      ) : null}
      {editable ? (
        <>
          <StudioBlockerList orgSlug={orgSlug} needsKyb={needsKyb} blockers={blockerList} linkedToExempt={EXEMPT_FIELD_BLOCKERS} textOf={blockerText} />
          {confirming === 'publish' ? (
            <StudioPublishConfirm
              confirmRef={confirmRef}
              onKeyDown={onConfirmKey}
              goal={goal}
              closesOn={formatDate(draft.closesOn, locale)}
              isBudget={draft.format === 'BUDGET'}
              reviewNeeded={reviewNeeded}
              committed={committed}
              onCommittedChange={setCommitted}
              terms={terms}
              tariffAccepted={tariffAccepted}
              onTariffAcceptedChange={setTariffAccepted}
              onConfirm={publish}
              onCancel={cancelConfirmation}
            />
          ) : (
            <button ref={publishButton} type="button" className={primaryButton} disabled={!canPublish} aria-describedby={syncing ? 'studio-syncing' : blockers.length > 0 ? 'studio-publish-hint' : undefined} onClick={() => setConfirming('publish')} data-testid="studio-publish">
              <span aria-hidden="true">{'🚀 '}</span>
              {busy === 'publish' ? t('actions.publishing') : t(reviewNeeded ? 'actions.publishReview' : 'actions.publish')}
            </button>
          )}
          {blockers.length > 0 ? (
            <p id="studio-publish-hint" className="text-xs text-slate-300">
              {t('actions.publishHint')}
            </p>
          ) : null}
          <button type="button" className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-white/70 px-4 font-semibold text-white hover:bg-white/10 disabled:opacity-60" disabled={busy !== null} onClick={save} data-testid="studio-save">
            <span aria-hidden="true">{'💾 '}</span>
            {busy === 'save' ? t('actions.saving') : t('actions.saveDraft')}
          </button>
          {draft.initiativeId !== null ? (
            confirming === 'discard' ? (
              <div ref={confirmRef} tabIndex={-1} role="alertdialog" aria-labelledby="studio-discard-title" onKeyDown={onConfirmKey} className="flex flex-col gap-3 rounded-xl bg-red-50 p-3 text-red-950">
                <p id="studio-discard-title" className="font-bold">
                  {t('discard.title')}
                </p>
                <p className="text-sm">{t('discard.body')}</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={`${primaryButton} sm:w-auto`} onClick={discard} data-testid="studio-confirm-discard">
                    {t('discard.yes')}
                  </button>
                  <button type="button" className={`${secondaryButton} sm:w-auto`} onClick={cancelConfirmation}>
                    {t('discard.no')}
                  </button>
                </div>
              </div>
            ) : (
              <button ref={discardButton} type="button" className="inline-flex min-h-11 items-center justify-center font-semibold text-slate-200 underline underline-offset-4 disabled:opacity-60" disabled={busy !== null || syncing} aria-describedby={syncing ? 'studio-syncing' : undefined} onClick={() => setConfirming('discard')} data-testid="studio-discard">
                {busy === 'discard' ? t('actions.discarding') : t('actions.discard')}
              </button>
            )
          ) : null}
          {/* Siempre en la página (vacío fuera de la espera): los lectores de pantalla solo anuncian una región viva que ya existía. */}
          <p id="studio-syncing" role="status" className="text-xs text-slate-300" data-testid={syncing ? 'studio-syncing' : undefined}>
            {syncing ? t('actions.syncing') : ''}
          </p>
        </>
      ) : null}
      {lock === 'SOFT' ? (
        <button type="button" className={primaryButton} disabled={busy !== null} onClick={save} data-testid="studio-save">
          <span aria-hidden="true">{'💾 '}</span>
          {busy === 'save' ? t('actions.saving') : t('actions.saveChanges')}
        </button>
      ) : null}
      {lock !== 'NONE' ? (
        <div className="flex flex-wrap gap-3 text-sm">
          {publicHref ? (
            <Link href={publicHref} className={`${linkClass} text-amber-300`}>
              {t('links.public')}
            </Link>
          ) : null}
          {posterHref ? (
            <Link href={posterHref} className={`${linkClass} text-amber-300`} data-testid="studio-poster-link">
              {t('links.poster')}
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="flex flex-col gap-5">
      {justPublished && stored ? <StudioPublishedNotice publishedRef={publishedRef} walletId={stored.walletEscrowId} posterHref={posterHref} publicHref={publicHref} title={draft.title} {...(shareText ? { shareText } : {})} /> : null}
      {justSubmitted && exemptReview?.pendingDeadlineIso ? <StudioSubmittedNotice /> : null}
      {exemptReview?.last?.status === 'REJECTED' && !exemptReview.pendingDeadlineIso ? (
        <FormAlert tone="error" focusOnShow={false}>
          <span data-testid="studio-exempt-rejected-banner">
            {t('exempt.review.rejectedBanner')}{' '}
            <a href="#studio-exempt-title" className="inline-flex min-h-11 items-center font-bold underline underline-offset-4">
              {t('exempt.review.rejectedBannerLink')}
            </a>
          </span>
        </FormAlert>
      ) : null}
      {lock === 'SOFT' ? <FormAlert tone="info">{t(isVoucherDraft(draft) ? 'lock.softVouchers' : 'lock.soft')}</FormAlert> : null}
      {resizedMismatch ? (
        <FormAlert tone="error">
          <span data-testid="studio-resized-mismatch">{t('resized.mismatch')}</span>
        </FormAlert>
      ) : resizedBoard ? (
        <div className="rounded-xl border-2 border-varsity-navy bg-varsity-ivory p-3 text-sm text-varsity-navy" data-testid="studio-resized-notice">
          <p className="font-extrabold">
            <span aria-hidden="true">{'🗳️ '}</span>
            {t('resized.notice')}
          </p>
          <p>
            {resized && resized.votedGoalCents !== resizedBoard.goalCents
              ? t('resized.detailAfterLoss', { original: formatCents(resizedBoard.originalGoalCents, locale), voted: formatCents(resized.votedGoalCents, locale), goal: formatCents(resizedBoard.goalCents, locale) })
              : t('resized.detail', { original: formatCents(resizedBoard.originalGoalCents, locale), goal: formatCents(resizedBoard.goalCents, locale) })}
          </p>
        </div>
      ) : lock === 'ALL' && !exemptReview?.pendingDeadlineIso ? (
        <FormAlert tone="info">{t('lock.all')}</FormAlert>
      ) : null}
      {board.kind === 'BUDGET' && editable ? <StudioExemptSlotsNotice lock={board.lock} slots={context.exemptSlots} initiativeId={draft.initiativeId} /> : null}
      {board.kind === 'BUDGET' && board.lock.blocked ? (
        <div role="status" className="rounded-2xl border-2 border-red-700 bg-red-50 p-3.5 text-sm text-red-950" data-testid="studio-lock-alert">
          <p className="font-extrabold">
            <span aria-hidden="true">{'🛡️ '}</span>
            {t('lockAlert.title')}
          </p>
          <p>{t('lockAlert.body', { term: board.lock.term ?? '' })}</p>
        </div>
      ) : null}
      {message && message.tone === 'error' ? (
        <FormAlert tone="error">
          {message.text}
          {message.list ? (
            <ul className="ms-5 mt-1 list-disc font-normal">
              {message.list.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : null}
        </FormAlert>
      ) : null}
      <div className="mobile-stack grid gap-6 lg:grid-cols-12">
        <div className="flex flex-col gap-6 lg:col-span-7">
          <section aria-label={t('formLabel')} className="korum-trust-vault p-5 sm:p-6">
            <StudioFields draft={draft} context={context} lock={lock} rewardPresets={rewardPresets} ticketFeeUnitCents={ticketFeeUnitCents} board={board} today={today} maxCloseOn={maxCloseOn} onChange={change} errors={errors} />
          </section>
          {showExempt ? (
            <StudioExemptSection
              orgSlug={orgSlug}
              // Recién creada, el Estudio se vuelve a montar al llegar la página: hasta entonces no se adjunta (el fichero elegido se perdería).
              initiativeId={syncing ? null : draft.initiativeId}
              purpose={draft.exemptPurpose ?? EMPTY_EXEMPT_PURPOSE}
              onChange={(exemptPurpose) => change({ exemptPurpose })}
              editable={editable}
              showErrors={attempted}
              blockers={blockers}
              review={exemptReview}
              today={today}
              maxBytes={evidenceMaxBytes}
            />
          ) : null}
        </div>
        <div className="lg:col-span-5">
          {resizedMismatch ? null : (
            <StudioBoardView goalCapCents={editable ? (context.goalCapCents ?? null) : null} board={board} context={context} contingencyBps={draft.contingencyBps} ticketFeeMode={draft.ticketFeeMode} footer={footer} resized={resizedBoard} resizedSettles={stored?.status === 'GOAL_REACHED' || stored?.status === 'CLOSED'} gatewayCovered={stored?.absorbsGatewayCostByKorum === true} />
          )}
        </div>
      </div>
    </div>
  );
}

/** Fecha de cierre con el formato del idioma (`AAAA-MM-DD` en hora de España, sin que el huso la corra un día). */
function formatDate(isoDate: string, locale: 'es' | 'ca' | 'en'): string {
  const [year, month, day] = isoDate.split('-').map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, day)));
}
