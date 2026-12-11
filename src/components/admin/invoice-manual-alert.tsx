'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { resolveAlertWithNoteAction, type NoteResolveResult } from '@/app/[locale]/(superadmin)/admin/actions';
import { useToast } from '@/components/ui/toast-provider';
import { ADMIN_NOTE_MIN, KYB_NOTE_MAX } from '@/core/admin/org-360-rules';
import { useRouter } from '@/i18n/navigation';
import { FIELD, PRIMARY } from './entity-action';
import { focusLater } from './rules-action';

/**
 * Una factura que la tarea diaria no puede emitir por sí sola (Sprint 5.20b): la rectificativa de una factura emitida con otro NIF de KORUM, o la de una
 * liquidación a una entidad sin un NIF válido. Si no se arregla en la plataforma, se emite fuera y se cierra aquí con una **nota obligatoria**, que queda en la
 * auditoría. Cerrarla no emite nada ni mueve dinero: solo deja constancia. El mismo formulario cierra el aviso de devolución repetido (`kind="repeatedRefund"`,
 * Sprint 5.20c3c, N67), con lo que se ha comprobado en PAYCOMET.
 */
export function InvoiceManualAlert({ alertId, describedBy, kind = 'invoice' }: { alertId: string; describedBy: string; kind?: 'invoice' | 'repeatedRefund' }) {
  const texts = kind === 'invoice' ? { close: 'invoicePending.manualClose', resolved: 'invoicePending.manualResolved' } : { close: 'repeatedRefund.close', resolved: 'repeatedRefund.resolved' };
  const t = useTranslations('admin.alerts');
  const router = useRouter();
  const { toast } = useToast();
  const [pending, startTransition] = useTransition();
  const [note, setNote] = useState('');
  const [result, setResult] = useState<NoteResolveResult | null>(null);
  const [failed, setFailed] = useState(false);
  const id = useId();
  const noteWrong = result?.status === 'INVALID';

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const outcome = await resolveAlertWithNoteAction({ alertId, note: note.trim() });
        setResult(outcome);
        if (outcome.status === 'RESOLVED') {
          toast({ tone: 'success', title: t(texts.resolved) });
          router.refresh();
          document.getElementById('admin-alerts')?.focus();
        } else focusLater(outcome.status === 'INVALID' ? `${id}-note` : `${id}-resolve`);
      } catch {
        setFailed(true);
        focusLater(`${id}-resolve`);
      }
    });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2" data-testid={kind === 'invoice' ? 'invoice-manual' : 'repeated-refund'}>
      <label htmlFor={`${id}-note`} className="font-semibold">
        {t('blocked.noteLabel')}
      </label>
      <textarea
        id={`${id}-note`}
        value={note}
        rows={3}
        maxLength={KYB_NOTE_MAX}
        onChange={(event) => setNote(event.target.value)}
        aria-describedby={noteWrong ? `${id}-note-error ${id}-note-hint` : `${id}-note-hint`}
        aria-invalid={noteWrong}
        className={`${FIELD} h-auto py-2 text-ink`}
        data-testid="invoice-manual-note"
      />
      <p id={`${id}-note-hint`} className="text-sm">
        {t('blocked.noteHint', { min: ADMIN_NOTE_MIN, max: KYB_NOTE_MAX })}
      </p>
      {noteWrong ? (
        <p id={`${id}-note-error`} role="alert" className="text-sm font-semibold">
          {t('blocked.noteError', { min: ADMIN_NOTE_MIN })}
        </p>
      ) : null}
      <p id={`${id}-close-hint`} className="text-sm font-semibold">
        {t(texts.close)}
      </p>
      <button id={`${id}-resolve`} type="submit" disabled={pending || note.trim().length < ADMIN_NOTE_MIN} aria-describedby={`${id}-note-hint ${id}-close-hint ${describedBy}`} className={`${PRIMARY} self-start`} data-testid="invoice-manual-resolve">
        {pending ? t('blocked.resolving') : t('blocked.resolve')}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold">
          {t('blocked.failed')}
        </p>
      ) : null}
      {result && result.status !== 'RESOLVED' && result.status !== 'INVALID' ? (
        <p role="alert" className="text-sm font-semibold">
          {t(`blocked.outcome.${result.status}`)}
        </p>
      ) : null}
    </form>
  );
}
