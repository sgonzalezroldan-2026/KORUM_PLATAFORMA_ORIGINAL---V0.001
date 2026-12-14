'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState } from 'react';
import { sendToKorumAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/soporte/actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { ENTITY_TOPICS, SUPPORT_ATTACHMENT_MAX_MB, SUPPORT_ATTACHMENTS_MAX, type EntityTopic } from '@/core/support/support-inbox-rules';
import { cleanSupportText, SUPPORT_MESSAGE_MAX, SUPPORT_MESSAGE_MIN, SUPPORT_SUBJECT_MAX, SUPPORT_SUBJECT_MIN } from '@/core/support/support-text';
import { cleanIdeaText } from '@/core/ideas/idea-text';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { useApprovalsNotice } from './approvals-notice';

/**
 * Buzón prioritario de la entidad hacia KORUM (Sprint 4.4c, prototipo `function submitSchoolTicketToSuperAdmin`). Quien firma escribe con la sesión
 * y el segundo factor; el servidor añade la entidad y el acuse sale a su correo. Los mismos mínimos que el servidor se comprueban aquí, junto al campo y
 * moviendo el foco al primero que falla; el éxito se anuncia en el aviso de la página y el formulario se vacía. Desde una deuda («pedir un acuerdo», Sprint 5.20c2)
 * llega con el tema y el asunto ya puestos (`preset`), que se pueden cambiar. Desde el Sprint 5.20c3d (decisión 226) admite hasta 3 adjuntos, un PDF o una imagen
 * de hasta 4 MB cada uno, que se suben uno a uno por su ruta (las acciones tienen un tope de 1 MB) y viajan con el mensaje por su identificador.
 */
const SUPPORT_ATTACHMENT_MAX_BYTES = SUPPORT_ATTACHMENT_MAX_MB * 1024 * 1024;

export function SupportKorumForm({ orgSlug, canAct, preset, forProfitSchool = false }: { orgSlug: string; canAct: boolean; preset?: { topic: EntityTopic; subject: string }; forProfitSchool?: boolean }) {
  const t = useTranslations('panel.support.korum');
  const te = useTranslations('panel.support.errors');
  const locale = useLocale();
  const router = useRouter();
  const notify = useApprovalsNotice();
  const ids = { topic: useId(), subject: useId(), message: useId(), counter: useId(), limits: useId(), subjectError: useId(), messageError: useId(), files: useId(), filesHelp: useId(), filesError: useId() };
  const subjectField = useRef<HTMLInputElement>(null);
  const messageField = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileList = useRef<HTMLUListElement>(null);
  const focusPainted = useFocusPainted();
  const [attachments, setAttachments] = useState<{ fileId: string; name: string }[]>([]);
  const [uploading, setUploading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileStatus, setFileStatus] = useState('');
  const [topic, setTopic] = useState<EntityTopic>(preset?.topic ?? 'OTHER');
  const [subject, setSubject] = useState(preset?.subject ?? '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setErrorText] = useState<{ text: string; field: 'subject' | 'message' | null; at: number } | null>(null);
  const setError = (text: string | null, field: 'subject' | 'message' | null = null) => setErrorText(text === null ? null : { text, field, at: Date.now() });

  /** Sube un adjunto por su ruta; el servidor comprueba el tipo por su contenido y el tamaño. */
  async function upload(file: File) {
    setFileError(null);
    setFileStatus('');
    if (file.size > SUPPORT_ATTACHMENT_MAX_BYTES) {
      setFileError(t('files.errors.TOO_LARGE', { size: SUPPORT_ATTACHMENT_MAX_MB }));
      return;
    }
    setUploading(true);
    try {
      const body = new FormData();
      body.set('file', file);
      const response = await fetch(`/api/panel/soporte-adjunto?${new URLSearchParams({ orgSlug }).toString()}`, { method: 'POST', body });
      const result = (await response.json()) as { ok: boolean; fileId?: string; error?: string };
      if (result.ok && result.fileId) {
        const fileId = result.fileId;
        setAttachments((previous) => [...previous, { fileId, name: file.name }]);
        setFileStatus(t('files.added', { name: file.name }));
        // Tras pintar: el campo se desactivó al subir y, con el máximo, desaparece; el foco vuelve a él o al «Quitar» del último adjunto.
        focusPainted(() => fileInput.current ?? fileList.current?.querySelector<HTMLButtonElement>('li:last-child button') ?? null);
      } else {
        const key = `files.errors.${result.error ?? 'failed'}`;
        setFileError(t.has(key) ? t(key, { size: SUPPORT_ATTACHMENT_MAX_MB }) : t('files.errors.failed'));
      }
    } catch {
      setFileError(t('files.errors.failed'));
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  function removeAttachment(fileId: string) {
    setFileStatus('');
    setAttachments((previous) => previous.filter((item) => item.fileId !== fileId));
    // Tras pintar: con el máximo de adjuntos el campo del archivo no existía y vuelve a aparecer al quitar uno.
    focusPainted(() => fileInput.current);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (cleanIdeaText(subject).length < SUPPORT_SUBJECT_MIN) {
      setError(t('errors.subject', { min: SUPPORT_SUBJECT_MIN }), 'subject');
      subjectField.current?.focus();
      return;
    }
    if (cleanSupportText(message).length < SUPPORT_MESSAGE_MIN) {
      setError(t('errors.message', { min: SUPPORT_MESSAGE_MIN }), 'message');
      messageField.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await sendToKorumAction(orgSlug, locale, attachments.length > 0 ? { topic, subject, message, attachments: attachments.map((item) => item.fileId) } : { topic, subject, message });
      if (result.status === 'OK') {
        notify(t('sent', { code: result.ticketCode }));
        setSubject('');
        setMessage('');
        setTopic('OTHER');
        setAttachments([]);
        setFileError(null);
        setFileStatus('');
        router.refresh();
      } else setError(te(result.reason));
    } catch {
      setError(te('generic'));
    } finally {
      setBusy(false);
    }
  }

  if (!canAct) return <p className="rounded-xl border-2 border-stone-300 bg-stone-50 p-3 font-semibold text-ink-soft">{t('readOnly')}</p>;

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="korum-trust-vault flex flex-col gap-3 p-5" aria-busy={busy} data-testid="support-korum-form">
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.topic} className="font-bold text-varsity-navy">
          {t('topicLabel')}
        </label>
        <select id={ids.topic} value={topic} onChange={(event) => setTopic(event.target.value as EntityTopic)} className="min-h-11 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 font-semibold">
          {ENTITY_TOPICS.map((option) => (
            <option key={option} value={option}>
              {t(forProfitSchool && option === 'INITIATIVE' ? 'topicsSchool.INITIATIVE' : `topics.${option}`)}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.subject} className="font-bold text-varsity-navy">
          {t('subjectLabel')}
        </label>
        <input id={ids.subject} ref={subjectField} value={subject} onChange={(event) => {
            setSubject(event.target.value);
            if (error?.field === 'subject') setError(null);
          }} maxLength={SUPPORT_SUBJECT_MAX} aria-invalid={error?.field === 'subject' ? true : undefined} aria-describedby={error?.field === 'subject' ? `${ids.limits} ${ids.subjectError}` : ids.limits} className="min-h-11 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 text-base aria-invalid:border-red-700" />
        {error?.field === 'subject' ? (
          <p id={ids.subjectError} role="alert" className="text-sm font-semibold text-red-800">
            {error.text}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.message} className="font-bold text-varsity-navy">
          {t('messageLabel')}
        </label>
        <textarea id={ids.message} ref={messageField} value={message} onChange={(event) => {
            setMessage(event.target.value);
            if (error?.field === 'message') setError(null);
          }} maxLength={SUPPORT_MESSAGE_MAX} rows={5} aria-invalid={error?.field === 'message' ? true : undefined} aria-describedby={error?.field === 'message' ? `${ids.counter} ${ids.limits} ${ids.messageError}` : `${ids.counter} ${ids.limits}`} className="min-h-32 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 text-base aria-invalid:border-red-700" />
        <p id={ids.counter} className="text-sm text-ink-soft">
          {t('counter', { count: message.length, max: SUPPORT_MESSAGE_MAX })}
        </p>
        <p id={ids.limits} className="text-sm text-ink-soft">
          {t('limits', { subjectMin: SUPPORT_SUBJECT_MIN, messageMin: SUPPORT_MESSAGE_MIN })}
        </p>
        {error?.field === 'message' ? (
          <p id={ids.messageError} role="alert" className="text-sm font-semibold text-red-800">
            {error.text}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1" data-testid="support-korum-files">
        <label htmlFor={ids.files} className="font-bold text-varsity-navy">
          {t('files.label')}
        </label>
        <p id={ids.filesHelp} className="text-sm text-ink-soft">
          {t('files.help', { max: SUPPORT_ATTACHMENTS_MAX, size: SUPPORT_ATTACHMENT_MAX_MB })}
        </p>
        {attachments.length > 0 ? (
          <ul ref={fileList} className="flex flex-col gap-1" aria-label={t('files.listLabel')}>
            {attachments.map((item) => (
              <li key={item.fileId} className="flex flex-wrap items-center gap-2" data-testid="support-korum-file">
                <span className="wrap-break-word font-semibold text-emerald-900">{`📎 ${item.name}`}</span>
                <button type="button" onClick={() => removeAttachment(item.fileId)} className="min-h-11 text-sm font-semibold text-varsity-navy underline underline-offset-4" aria-label={t('files.removeNamed', { name: item.name })}>
                  {t('files.remove')}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {attachments.length < SUPPORT_ATTACHMENTS_MAX ? (
          <input
            id={ids.files}
            ref={fileInput}
            type="file"
            accept="application/pdf,image/png,image/jpeg,image/webp"
            disabled={uploading || busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void upload(file);
            }}
            aria-invalid={fileError ? true : undefined}
            aria-describedby={fileError ? `${ids.filesHelp} ${ids.filesError}` : ids.filesHelp}
            className="min-h-11 text-sm file:me-3 file:min-h-11 file:rounded-xl file:border-2 file:border-varsity-navy file:bg-white file:px-3 file:font-semibold"
            data-testid="support-korum-file-input"
          />
        ) : (
          <p id={ids.files} className="text-sm font-semibold text-ink-soft">
            {t('files.full', { max: SUPPORT_ATTACHMENTS_MAX })}
          </p>
        )}
        <p role="status" className="sr-only">
          {fileStatus}
        </p>
        {uploading ? (
          <p role="status" className="text-sm text-ink-soft">
            {t('files.uploading')}
          </p>
        ) : null}
        {fileError ? (
          <p id={ids.filesError} role="alert" className="text-sm font-semibold text-red-800" data-testid="support-korum-file-error">
            {fileError}
          </p>
        ) : null}
      </div>
      {error && error.field === null ? <FormAlert key={error.at}>{error.text}</FormAlert> : null}
      <button type="submit" disabled={busy || uploading} aria-busy={busy} className="tactile-btn self-start disabled:opacity-60">
        {busy ? t('sending') : t('send')}
      </button>
    </form>
  );
}
