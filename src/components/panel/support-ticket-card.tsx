'use client';

import clsx from 'clsx';
import { useFormatter, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { answerTicketAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/soporte/actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { REPLY_MAX, REPLY_MIN } from '@/core/support/support-inbox-rules';
import { cleanSupportText, imageRemovalDeadline, imageRemovalSince, REOPEN_DAYS, THREAD_MESSAGES_PER_SIDE } from '@/core/support/support-text';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { InboxTicket } from '@/repositories/support-inbox.repository';
import { useApprovalsNotice } from './approvals-notice';

/**
 * Una consulta de una familia al centro (Sprint 4.4c). Se ve el código, el tema, la fecha y el texto, **nunca quién escribe**: el centro contesta desde
 * la plataforma y la familia lo ve en *Mi cuenta* (y recibe un aviso sin el texto). Es una conversación corta (Sprint 5.24a): hasta 5 respuestas por lado mientras
 * no esté resuelta; el estado no retrocede (solo la familia la reabre, 14 días). Una petición de retirar una imagen enseña su plazo de 72 horas. El éxito se anuncia en el aviso de la página (la tarjeta cambia de lista al resolverse y se vuelve a montar); los errores van junto al
 * formulario y se anuncian aunque se repitan.
 */
type Answer = { reply?: string; status?: 'IN_PROGRESS' | 'RESOLVED'; imageRemoved?: true; confirmUnchanged?: true };
type Success = string | ((notified: boolean) => string);

export function SupportTicketCard({ orgSlug, ticket, canAct, now }: { orgSlug: string; ticket: InboxTicket; canAct: boolean; now: string }) {
  const t = useTranslations('panel.support');
  const format = useFormatter();
  const router = useRouter();
  const notify = useApprovalsNotice();
  const ids = { reply: useId(), help: useId(), resolve: useId(), fieldError: useId(), title: useId(), confirm: useId(), removed: useId(), removedHelp: useId(), removedError: useId() };
  const replyField = useRef<HTMLTextAreaElement>(null);
  const [reply, setReply] = useState('');
  const [resolveToo, setResolveToo] = useState(false);
  /** Una petición de retirar una imagen solo se resuelve diciendo que se ha retirado; si no, KORUM deja de verla. */
  const removedBox = useRef<HTMLInputElement>(null);
  const [removed, setRemoved] = useState(false);
  const [removedMissing, setRemovedMissing] = useState(false);
  /** Un texto demasiado corto se avisa junto al campo y el foco va al campo; lo que responde el servidor, en el aviso del formulario (que recibe el foco). */
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Resolver sin haber contestado, con un texto a medias o con un mensaje de la familia sin contestar la deja sin respuesta: pide confirmación en línea, con el foco en ella. */
  const [confirmingResolve, setConfirmingResolve] = useState(false);
  const confirmRef = useRef<HTMLDivElement>(null);
  /** La petición de retirada que el servidor devolvió porque no se ha cambiado ninguna imagen (N153): se vuelve a mandar si quien firma lo confirma. */
  const [unchanged, setUnchanged] = useState<{ payload: Answer; success: Success } | null>(null);
  const unchangedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (unchanged) unchangedRef.current?.focus();
  }, [unchanged]);
  const [error, setErrorText] = useState<{ text: string; at: number } | null>(null);
  const setError = (text: string | null) => setErrorText(text === null ? null : { text, at: Date.now() });
  useEffect(() => {
    if (confirmingResolve) confirmRef.current?.focus();
  }, [confirmingResolve]);
  const open = ticket.status !== 'RESOLVED';
  const answers = ticket.messages.filter((message) => message.author === 'ANSWERER').length;
  const hasReply = answers > 0;
  const canReply = answers < THREAD_MESSAGES_PER_SIDE;
  /** La familia escribió después de la última respuesta: se dice, para que no se pierda entre las demás. */
  const awaiting = open && ticket.messages.at(-1)?.author === 'SENDER';
  const isRemoval = ticket.topic === 'IMAGE_REMOVAL' && open;
  const removalDeadline = isRemoval ? imageRemovalDeadline(new Date(imageRemovalSince(ticket))) : null;
  const resolveDirectly = hasReply && !awaiting && reply.trim() === '';
  // Gastados todos sus mensajes, la familia ya no puede reabrirla: la confirmación no lo promete.
  const familyCanReopen = ticket.messages.filter((message) => message.author === 'SENDER').length < THREAD_MESSAGES_PER_SIDE;

  async function send(payload: Answer, success: Success) {
    setBusy(true);
    setError(null);
    setFieldError(null);
    try {
      const result = await answerTicketAction(orgSlug, { ticketCode: ticket.ticketCode, ...payload });
      if (result.status === 'OK') {
        setUnchanged(null);
        notify(typeof success === 'string' ? success : success(result.notified === true));
        setConfirmingResolve(false);
        setReply('');
        setResolveToo(false);
        setRemoved(false);
        setRemovedMissing(false);
        router.refresh();
      } else if (result.reason === 'NO_IMAGE_CHANGES') {
        setConfirmingResolve(false);
        setUnchanged({ payload, success });
      } else {
        setUnchanged(null);
        setError(t(`errors.${result.reason}`));
      }
    } catch {
      setError(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  /** En una petición de retirada, resolver exige la casilla: el aviso sale junto a ella y el foco va a ella. */
  function removalMissing(): boolean {
    if (!isRemoval || removed) return false;
    setError(null);
    setRemovedMissing(true);
    removedBox.current?.focus();
    return true;
  }

  const resolution = () => ({ status: 'RESOLVED' as const, ...(isRemoval ? { imageRemoved: true as const } : {}) });

  /** La casilla se mira otra vez al confirmar: se puede haber desmarcado con la confirmación abierta. */
  function resolveNow() {
    if (!removalMissing()) void send(resolution(), t('markedResolved', { code: ticket.ticketCode }));
  }

  function askResolve() {
    if (removalMissing()) return;
    setUnchanged(null);
    if (resolveDirectly) resolveNow();
    else setConfirmingResolve(true);
  }

  function submitReply(event: React.FormEvent) {
    event.preventDefault();
    if (cleanSupportText(reply).length < REPLY_MIN) {
      setError(null);
      setFieldError(t('errors.REPLY_TOO_SHORT', { min: REPLY_MIN }));
      replyField.current?.focus();
      return;
    }
    if (resolveToo && removalMissing()) return;
    void send({ reply, ...(resolveToo ? resolution() : {}) }, (notified) => t(resolveToo ? (notified ? 'sentAndResolved' : 'resolvedNoNotice') : notified ? 'sent' : 'sentNoNotice', { code: ticket.ticketCode }));
  }

  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeZone: 'Europe/Madrid' });
  const dateTime = (value: Date) => format.dateTime(value, MADRID_DATE_TIME);

  return (
    <li aria-labelledby={ids.title} className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid="support-ticket" data-ticket-code={ticket.ticketCode} data-status={ticket.status}>
      <p className="flex flex-wrap items-center justify-between gap-2 font-extrabold text-varsity-navy">
        <span id={ids.title} className="min-w-0 wrap-break-word">{`${ticket.ticketCode} · ${ticket.subject}`}</span>
        <span className={clsx('rounded-full border-2 px-3 py-0.5 text-sm font-bold', open ? 'border-amber-500 bg-amber-50 text-amber-950' : 'border-stone-300 text-ink-soft')}>{t(`status.${ticket.status}`)}</span>
      </p>
      <p className="text-sm text-ink-soft">{t('line', { topic: t(`topics.${ticket.topic}`), date: date(ticket.createdAt) })}</p>
      {removalDeadline ? (
        <p className="rounded-xl border-2 border-amber-500 bg-amber-50 p-3 font-semibold text-amber-950" data-testid="support-image-deadline">
          {t(removalDeadline.getTime() > Date.parse(now) ? 'imageDeadline' : 'imageDeadlinePassed', { date: dateTime(removalDeadline) })}
        </p>
      ) : null}
      {awaiting ? (
        <p className="text-sm font-extrabold text-amber-900" data-testid="support-awaiting">
          {t('awaiting')}
        </p>
      ) : null}
      <p className="whitespace-pre-line wrap-break-word rounded-xl border border-stone-200 bg-stone-50 p-3" data-testid="support-ticket-message">
        {ticket.message === '' ? t('purged') : ticket.message}
      </p>
      {ticket.messages.map((message) => (
        <p
          key={message.id}
          className={clsx('whitespace-pre-line wrap-break-word rounded-xl border p-3', message.author === 'ANSWERER' ? 'border-emerald-200 bg-emerald-50 text-emerald-950' : 'border-stone-200 bg-stone-50')}
          data-testid={message.author === 'ANSWERER' ? 'support-ticket-reply' : 'support-ticket-follow-up'}
        >
          <span className="font-extrabold">{`${t(message.author === 'ANSWERER' ? 'yourReply' : 'theirMessage', { date: date(message.createdAt) })} `}</span>
          {message.body}
          {message.hidden ? <span className="mt-1 block text-sm font-bold text-red-900">{t('hiddenByKorum')}</span> : null}
        </p>
      ))}

      {canAct && open && ticket.message !== '' ? (
        <div className="flex flex-col gap-3 border-t border-stone-200 pt-3">
          {isRemoval ? (
            <div className="flex flex-col gap-1 rounded-xl border-2 border-varsity-navy/20 p-3">
              <label htmlFor={ids.removed} className="flex min-h-11 items-center gap-3 font-semibold text-varsity-navy">
                <input
                  id={ids.removed}
                  ref={removedBox}
                  type="checkbox"
                  disabled={busy}
                  checked={removed}
                  onChange={(event) => {
                    setUnchanged(null);
                    setRemoved(event.target.checked);
                    setRemovedMissing(false);
                  }}
                  aria-describedby={removedMissing ? `${ids.removedHelp} ${ids.removedError}` : ids.removedHelp}
                  aria-invalid={removedMissing ? true : undefined}
                  className="korum-check"
                />
                {t('imageRemoved.label')}
              </label>
              <p id={ids.removedHelp} className="text-sm text-ink-soft">
                {t(ticket.canNotify ? 'imageRemoved.help' : 'imageRemoved.helpNoAccount')}
              </p>
              {removedMissing ? (
                <p id={ids.removedError} role="alert" className="text-sm font-semibold text-red-800">
                  {t('errors.IMAGE_NOT_CONFIRMED')}
                </p>
              ) : null}
            </div>
          ) : null}
          {canReply ? (
            <form noValidate onSubmit={submitReply} className="flex flex-col gap-2">
              <label htmlFor={ids.reply} className="font-bold text-varsity-navy">
                {t(hasReply ? 'replyAgainLabel' : 'replyLabel')}
              </label>
              <textarea
                id={ids.reply}
                ref={replyField}
                value={reply}
                onChange={(event) => {
                  // Lo que se iba a confirmar ya no es lo escrito (N153): se vuelve a enviar desde el formulario.
                  setUnchanged(null);
                  setReply(event.target.value);
                  setFieldError(null);
                }}
                maxLength={REPLY_MAX}
                readOnly={busy}
                rows={4}
                aria-describedby={fieldError ? `${ids.help} ${ids.fieldError}` : ids.help}
                aria-invalid={fieldError ? true : undefined}
                className="min-h-28 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 text-base aria-invalid:border-red-700"
              />
              <p id={ids.help} className="text-sm text-ink-soft">
                {t(ticket.canNotify ? 'replyHelp' : 'replyHelpNoAccount', { min: REPLY_MIN, max: REPLY_MAX })}
              </p>
              {fieldError ? (
                <p id={ids.fieldError} role="alert" className="text-sm font-semibold text-red-800">
                  {fieldError}
                </p>
              ) : null}
              <label htmlFor={ids.resolve} className="flex min-h-11 items-center gap-3 font-semibold text-varsity-navy">
                <input id={ids.resolve} type="checkbox" disabled={busy} checked={resolveToo} onChange={(event) => { setUnchanged(null); setResolveToo(event.target.checked); }} className="korum-check" />
                {t('alsoResolve')}
              </label>
              {error ? <FormAlert key={error.at}>{error.text}</FormAlert> : null}
              <button type="submit" disabled={busy} aria-busy={busy} className="tactile-btn self-start disabled:opacity-60">
                {busy ? t('sending') : t('send')}
              </button>
            </form>
          ) : (
            <>
              <p className="text-sm text-ink-soft" data-testid="support-reply-limit">
                {t('limit', { max: THREAD_MESSAGES_PER_SIDE })}
              </p>
              {error ? <FormAlert key={error.at}>{error.text}</FormAlert> : null}
            </>
          )}
          <div className="flex flex-wrap gap-3">
            {ticket.status === 'OPEN' && !hasReply ? (
              <button type="button" disabled={busy} aria-describedby={ids.title} onClick={() => void send({ status: 'IN_PROGRESS' }, t('markedInProgress', { code: ticket.ticketCode }))} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60">
                {t('markInProgress')}
              </button>
            ) : null}
            <button
              type="button"
              disabled={busy}
              aria-describedby={ids.title}
              onClick={askResolve}
              className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60"
            >
              {t(hasReply ? 'markResolved' : 'markResolvedNoReply')}
            </button>
          </div>
          {unchanged ? (
            <div ref={unchangedRef} tabIndex={-1} role="group" aria-labelledby={`${ids.confirm}-unchanged`} className="flex flex-col gap-3 rounded-xl border-2 border-amber-500 bg-amber-50 p-3" data-testid="support-unchanged-confirm">
              <p id={`${ids.confirm}-unchanged`} className="font-semibold text-amber-950">
                {t('unchanged.text')}
              </p>
              <div className="flex flex-wrap gap-3">
                <button type="button" disabled={busy} onClick={() => void send({ ...unchanged.payload, confirmUnchanged: true }, unchanged.success)} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy bg-varsity-navy px-4 font-bold text-varsity-ivory disabled:opacity-60">
                  {t('unchanged.yes')}
                </button>
                <button type="button" disabled={busy} onClick={() => {
                  // El botón desaparece con la pregunta: el foco vuelve a la casilla (WCAG 2.4.3).
                  setUnchanged(null);
                  setRemoved(false);
                  removedBox.current?.focus();
                }} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60">
                  {t('unchanged.no')}
                </button>
              </div>
            </div>
          ) : null}
          {confirmingResolve ? (
            <div ref={confirmRef} tabIndex={-1} role="group" aria-labelledby={ids.confirm} className="flex flex-col gap-3 rounded-xl border-2 border-amber-500 bg-amber-50 p-3" data-testid="support-resolve-confirm">
              <p id={ids.confirm} className="font-semibold text-amber-950">
                {ticket.canNotify
                  ? `${t(`confirmResolve.${isRemoval ? 'textRemoval' : 'text'}${reply.trim() !== '' ? 'WithDraft' : hasReply ? 'Awaiting' : ''}`)} ${familyCanReopen ? t('confirmResolve.reopen', { days: REOPEN_DAYS }) : t('confirmResolve.noReopen')}`
                  : t(reply.trim() !== '' ? 'confirmResolve.textNoAccountWithDraft' : 'confirmResolve.textNoAccount')}
              </p>
              <div className="flex flex-wrap gap-3">
                <button type="button" disabled={busy} onClick={resolveNow} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy bg-varsity-navy px-4 font-bold text-varsity-ivory disabled:opacity-60">
                  {t('confirmResolve.yes')}
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirmingResolve(false)} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60">
                  {t('confirmResolve.no')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
