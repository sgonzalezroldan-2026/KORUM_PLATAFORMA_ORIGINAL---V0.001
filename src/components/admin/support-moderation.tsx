'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';
import { closeImageRequestAction, moderateSupportReplyAction, type ModerationActionResult } from '@/app/[locale]/(superadmin)/admin/soporte/actions';
import { useToast } from '@/components/ui/toast-provider';
import { Link, useRouter } from '@/i18n/navigation';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ConsoleModerationView, PendingRemoval, ReportedReply } from '@/services/admin/support-moderation.service';
import { OUTLINE, PRIMARY } from './entity-action';
import { focusLater } from './rules-action';

/**
 * Lo que KORUM mira de las consultas a un centro (Sprint 5.24a): respuestas denunciadas por una familia (`L-121`), las ya decididas, para poder cambiar de
 * decisión, y las peticiones de retirar una imagen sin resolver, la que antes vence primero (`L-008`). La imagen se retira en la ficha de la entidad.
 */
export function SupportModeration({ view }: { view: ConsoleModerationView }) {
  const t = useTranslations('admin.support.moderation');
  const format = useFormatter();
  const router = useRouter();
  const { toast } = useToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<{ key: string; text: string } | null>(null);
  const date = (iso: string) => format.dateTime(new Date(iso), MADRID_DATE_TIME);

  const run = (key: string, action: () => Promise<ModerationActionResult>, done: string, focus: string) => {
    startTransition(async () => {
      setError(null);
      try {
        const result = await action();
        if (result.status === 'DONE') {
          toast({ tone: 'success', title: done });
          router.refresh();
          focusLater(focus);
        } else setError({ key, text: t(`outcome.${result.reason}`) });
      } catch {
        setError({ key, text: t('outcome.FAILED') });
      }
    });
  };

  const alert = (key: string) =>
    error?.key === key ? (
      <p role="alert" className="text-sm font-semibold text-red-900">
        {error.text}
      </p>
    ) : null;

  const reportBody = (report: ReportedReply) => (
    <>
      <p id={`report-line-${report.messageId}`} className="wrap-break-word text-sm text-ink-soft">{t('line', { code: report.ticketCode, entity: report.organizationName, date: date(report.reportedAt) })}</p>
      <p className="font-corp wrap-break-word font-extrabold text-varsity-navy">{report.subject}</p>
      <p className="whitespace-pre-wrap wrap-break-word rounded-xl border border-stone-200 bg-stone-50 p-3">
        <span className="font-extrabold">{`${t('question')} `}</span>
        {report.question}
      </p>
      <p className="whitespace-pre-wrap wrap-break-word rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-emerald-950">
        <span className="font-extrabold">{`${t('reply')} `}</span>
        {report.reply}
      </p>
      <p className="text-sm font-bold text-amber-950">{t('reason', { reason: t(`reasons.${report.reason}` as 'reasons.OTHER') })}</p>
    </>
  );

  const removalItem = (removal: PendingRemoval) => (
    <li key={removal.ticketCode} className="flex flex-col gap-2 rounded-2xl border-2 border-amber-500 bg-white p-4" data-testid="support-removal">
      <p id={`removal-line-${removal.ticketCode}`} className="wrap-break-word text-sm text-ink-soft">{t('line', { code: removal.ticketCode, entity: removal.organizationName, date: date(removal.createdAt) })}</p>
      <p className="font-bold text-amber-950">
        {removal.stage === 'TIME'
          ? t('removeBy', { removeBy: date(removal.removeBy), date: date(removal.deadline) })
          : t(removal.stage === 'NOW' ? 'removeNow' : 'deadlinePassed', { date: date(removal.deadline) })}
      </p>
      <p className="font-corp wrap-break-word font-extrabold text-varsity-navy">{removal.subject}</p>
      <p className="whitespace-pre-wrap wrap-break-word">{removal.message}</p>
      <div className="flex flex-wrap gap-2">
        {removal.organizationId ? (
          <Link href={`/admin/entidades/${removal.organizationId}#imagenes`} aria-describedby={`removal-line-${removal.ticketCode}`} className={`${OUTLINE} inline-flex items-center`}>
            {t('openEntity')}
          </Link>
        ) : null}
        <button type="button" disabled={pending} className={PRIMARY} onClick={() => run(removal.ticketCode, () => closeImageRequestAction({ ticketCode: removal.ticketCode, outcome: 'REMOVED' }), t('done.REMOVED'), 'removals-title')} data-testid="support-removal-done" aria-describedby={`removal-line-${removal.ticketCode}`}>
          {t('markRemoved')}
        </button>
        <button type="button" disabled={pending} className={OUTLINE} onClick={() => run(removal.ticketCode, () => closeImageRequestAction({ ticketCode: removal.ticketCode, outcome: 'NOT_FOUND' }), t('done.NOT_FOUND'), 'removals-title')} aria-describedby={`removal-line-${removal.ticketCode}`}>
          {t('markNotFound')}
        </button>
      </div>
      {alert(removal.ticketCode)}
    </li>
  );

  return (
    <>
      <section aria-labelledby="removals-title" className="flex flex-col gap-3" data-testid="support-removals">
        <h2 id="removals-title" tabIndex={-1} className="font-corp text-2xl font-extrabold text-varsity-navy">
          {t('removalsTitle', { count: view.removals.length })}
        </h2>
        <p className="text-ink-soft">{t('removalsIntro')}</p>
        {view.removals.length === 0 ? <p className="text-ink-soft">{t('removalsNone')}</p> : <ol className="flex flex-col gap-3">{view.removals.map(removalItem)}</ol>}
      </section>

      <section aria-labelledby="reports-title" className="flex flex-col gap-3" data-testid="support-reports">
        <h2 id="reports-title" tabIndex={-1} className="font-corp text-2xl font-extrabold text-varsity-navy">
          {t('reportsTitle', { count: view.pending.length })}
        </h2>
        <p className="text-ink-soft">{t('reportsIntro')}</p>
        {view.pending.length === 0 ? (
          <p className="text-ink-soft">{t('reportsNone')}</p>
        ) : (
          <ol className="flex flex-col gap-3">
            {view.pending.map((report) => (
              <li key={report.messageId} className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-navy/15 bg-white p-4" data-testid="support-report">
                {reportBody(report)}
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={pending} className={PRIMARY} onClick={() => run(`m${report.messageId}`, () => moderateSupportReplyAction({ messageId: report.messageId, decision: 'HIDE' }), t('done.HIDE'), 'reports-title')} data-testid="support-report-hide" aria-describedby={`report-line-${report.messageId}`}>
                    {t('hide')}
                  </button>
                  <button type="button" disabled={pending} className={OUTLINE} onClick={() => run(`m${report.messageId}`, () => moderateSupportReplyAction({ messageId: report.messageId, decision: 'KEEP' }), t('done.KEEP'), 'reports-title')} data-testid="support-report-keep" aria-describedby={`report-line-${report.messageId}`}>
                    {t('keep')}
                  </button>
                </div>
                {alert(`m${report.messageId}`)}
              </li>
            ))}
          </ol>
        )}
        {view.reviewed.length > 0 ? (
          <details className="rounded-2xl border border-patio-rule bg-white p-4" data-testid="support-reviewed">
            <summary className="min-h-11 cursor-pointer font-bold text-varsity-navy">{t('reviewedTitle', { count: view.reviewed.length })}</summary>
            <ol className="mt-3 flex flex-col gap-3">
              {view.reviewed.map((report) => {
                const decision = report.hidden ? 'RESTORE' : 'HIDE';
                return (
                  <li key={report.messageId} className="flex flex-col gap-2 border-t border-patio-rule pt-3" data-testid="support-reviewed-reply">
                    <p className="text-sm font-extrabold text-varsity-navy">{t(report.hidden ? 'hiddenState' : 'visibleState')}</p>
                    {reportBody(report)}
                    <button type="button" disabled={pending} className={`${OUTLINE} w-fit`} onClick={() => run(`h${report.messageId}`, () => moderateSupportReplyAction({ messageId: report.messageId, decision }), t(`done.${decision}`), 'reports-title')} data-testid={report.hidden ? 'support-report-restore' : 'support-report-hide-again'} aria-describedby={`report-line-${report.messageId}`}>
                      {t(report.hidden ? 'restore' : 'hide')}
                    </button>
                    {alert(`h${report.messageId}`)}
                  </li>
                );
              })}
            </ol>
          </details>
        ) : null}
      </section>
    </>
  );
}
