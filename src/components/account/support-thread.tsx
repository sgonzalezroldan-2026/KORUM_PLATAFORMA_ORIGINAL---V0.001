'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { followUpAction, reportReplyAction } from '@/app/[locale]/(account)/mi-cuenta/(inicio)/support-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { cleanSupportText, FOLLOW_UP_MAX, FOLLOW_UP_MIN, REPORT_REASONS, type ReportReason } from '@/core/support/support-text';
import type { ThreadMessage } from '@/repositories/support-thread.repository';
import { RefreshOnReturn } from '@/components/ui/refresh-on-return';

/**
 * La conversación de una consulta en *Mi cuenta* (Sprint 5.24a): las respuestas y lo que la familia escribe después, seguir escribiendo o reabrirla en los 14 días
 * siguientes a resolverse y denunciar una respuesta del centro (`L-121`). El servidor decide qué se puede (`followUp`); aquí solo se pinta.
 */

export type FollowUpKind = { kind: 'open' } | { kind: 'reopen'; until: string } | { kind: 'limit' } | { kind: 'closed' } | { kind: 'none' };

export interface SupportThreadProps {
  ticketCode: string;
  /** A quién se escribe: el nombre de la entidad o «KORUM». */
  to: string;
  target: 'ORGANIZATION' | 'SUPERADMIN';
  messages: ThreadMessage[];
  followUp: FollowUpKind;
}

export function SupportThread({ ticketCode, to, target, messages, followUp }: SupportThreadProps) {
  const t = useTranslations('account.support');
  const format = useFormatter();
  const router = useRouter();
  const ids = { write: useId(), help: useId(), error: useId() };
  const [text, setText] = useState('');
  const [error, setError] = useState<{ key: string; at: number } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState<number | null>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const focusPainted = useFocusPainted();
  const reportButtonId = (messageId: number) => `support-report-${ticketCode}-${messageId}`;
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeZone: 'Europe/Madrid' });
  const fail = (key: string) => setError({ key, at: Date.now() });

  // Lo que se ha hecho se anuncia y recibe el foco (el formulario que lo provocó desaparece o se vacía).
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (cleanSupportText(text).length < FOLLOW_UP_MIN) {
      fail('errors.tooShort');
      field.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const result = await followUpAction({ ticketCode, message: text });
      if (result.status === 'SENT') {
        setText('');
        setDone(result.reopened ? 'reopened' : result.target === 'ORGANIZATION' ? 'sentToEntity' : 'sentToKorum');
        router.refresh();
      } else if (result.status === 'LOGIN_REQUIRED') fail('errors.login');
      else fail(`errors.${result.reason}`);
    } catch {
      fail('errors.failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <RefreshOnReturn />
      {messages.length > 0 ? (
        <ol className="flex flex-col gap-2" aria-label={t('threadLabel', { code: ticketCode })}>
          {messages.map((message) => {
            const fromMe = message.author === 'SENDER';
            return (
              <li key={message.id} className={fromMe ? 'rounded-xl border border-stone-200 bg-stone-50 p-3' : 'rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-emerald-950'} data-testid="support-message" data-author={message.author}>
                <p className="text-sm font-extrabold">{t('messageBy', { who: fromMe ? t('you') : to, date: date(message.createdAt) })}</p>
                {message.hidden ? (
                  <p className="italic" data-testid="support-message-hidden">
                    {t('hidden')}
                  </p>
                ) : (
                  <p className="whitespace-pre-line wrap-break-word">{message.body}</p>
                )}
                {!fromMe && target === 'ORGANIZATION' && !message.hidden ? (
                  message.reported ? (
                    <p className="mt-1 text-sm font-semibold" data-testid="support-reported">
                      {t(message.reportReviewed ? 'reportReviewed' : 'reported')}
                    </p>
                  ) : reporting === message.id ? (
                    <ReportForm
                      ticketCode={ticketCode}
                      messageId={message.id}
                      onCancel={() => {
                        setReporting(null);
                        focusPainted(() => document.getElementById(reportButtonId(message.id)));
                      }}
                      onDone={() => {
                        setReporting(null);
                        setDone('reportSent');
                        router.refresh();
                      }}
                    />
                  ) : (
                    <button type="button" id={reportButtonId(message.id)} onClick={() => setReporting(message.id)} className="mt-1 inline-flex min-h-11 items-center text-sm font-bold underline">
                      {t('report')}
                    </button>
                  )
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}

      {done ? (
        <p ref={doneRef} tabIndex={-1} role="status" className="rounded-xl border-2 border-varsity-emerald bg-emerald-50 p-3 text-sm font-semibold text-emerald-950" data-testid="support-follow-up-done">
          {t(`done.${done}`)}
        </p>
      ) : null}

      {followUp.kind === 'open' || followUp.kind === 'reopen' ? (
        <details className="rounded-xl border-2 border-varsity-navy/20 p-3" data-testid="support-follow-up">
          <summary className="min-h-11 cursor-pointer py-2 font-bold text-varsity-navy">{t(followUp.kind === 'reopen' ? 'reopenSummary' : 'writeSummary')}</summary>
          <form noValidate onSubmit={send} className="flex flex-col gap-2" aria-busy={busy}>
            {followUp.kind === 'reopen' ? <p className="text-sm text-ink-soft">{t('reopenHint', { date: date(followUp.until) })}</p> : null}
            <label htmlFor={ids.write} className="font-bold text-varsity-navy">
              {t('writeLabel', { to })}
            </label>
            <textarea
              id={ids.write}
              ref={field}
              value={text}
              onChange={(event) => setText(event.target.value)}
              maxLength={FOLLOW_UP_MAX}
              rows={4}
              aria-describedby={error ? `${ids.help} ${ids.error}` : ids.help}
              aria-invalid={error?.key === 'errors.tooShort' ? true : undefined}
              className="min-h-28 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 text-base aria-invalid:border-red-700"
            />
            <p id={ids.help} className="text-sm text-ink-soft">
              {t('writeHelp')}
            </p>
            {error ? (
              <div id={ids.error}>
                <FormAlert key={error.at} focusOnShow={error.key !== 'errors.tooShort'}>
                  {t(error.key, { min: FOLLOW_UP_MIN })}
                </FormAlert>
              </div>
            ) : null}
            <button type="submit" disabled={busy} className="tactile-btn self-start">
              {busy ? t('sending') : t(followUp.kind === 'reopen' ? 'reopenSend' : 'send')}
            </button>
          </form>
        </details>
      ) : null}
      {followUp.kind === 'limit' ? <p className="text-sm text-ink-soft">{t('limit')}</p> : null}
      {followUp.kind === 'closed' ? <p className="text-sm text-ink-soft">{t('closed')}</p> : null}
    </div>
  );
}

/** Denunciar una respuesta: motivo de una lista cerrada, sin texto libre. */
function ReportForm({ ticketCode, messageId, onCancel, onDone }: { ticketCode: string; messageId: number; onCancel: () => void; onDone: () => void }) {
  const t = useTranslations('account.support');
  const ids = { reason: useId(), error: useId() };
  const [reason, setReason] = useState<ReportReason>('OFFENSIVE');
  const [error, setError] = useState<{ key: string; at: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => select.current?.focus(), []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await reportReplyAction({ ticketCode, messageId, reason });
      if (result.status === 'REPORTED') return onDone();
      setError({ key: result.status === 'LOGIN_REQUIRED' ? 'errors.login' : `errors.${result.reason}`, at: Date.now() });
    } catch {
      setError({ key: 'errors.failed', at: Date.now() });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-2 flex flex-col gap-2 text-varsity-navy" aria-busy={busy}>
      <label htmlFor={ids.reason} className="font-bold">
        {t('reportReason')}
      </label>
      <select id={ids.reason} ref={select} value={reason} onChange={(event) => setReason(event.target.value as ReportReason)} aria-describedby={error ? ids.error : undefined} className="min-h-11 rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 font-semibold">
        {REPORT_REASONS.map((option) => (
          <option key={option} value={option}>
            {t(`reasons.${option}`)}
          </option>
        ))}
      </select>
      <p className="text-sm">{t('reportHint')}</p>
      {error ? (
        <div id={ids.error}>
          <FormAlert key={error.at}>{t(error.key, { min: FOLLOW_UP_MIN })}</FormAlert>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className="tactile-btn">
          {t('reportSend')}
        </button>
        <button type="button" onClick={onCancel} className="min-h-11 rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy">
          {t('reportCancel')}
        </button>
      </div>
    </form>
  );
}
