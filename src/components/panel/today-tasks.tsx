import { getTranslations } from 'next-intl/server';
import { formatCents } from '@/core/finance/money';
import { todayTaskHref, type TodayTask } from '@/core/panel/today-tasks';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';

/**
 * «Hoy toca» (Sprint 5.25b, R-11): lo primero de la portada del panel. Una línea por tarea, con su botón; sin nada, «Todo al día». El orden ya viene
 * decidido (plazos y dinero primero).
 */
export async function TodayTasks({ locale, orgSlug, tasks, suspended }: { locale: Locale; orgSlug: string; tasks: TodayTask[]; suspended: boolean }) {
  // Suspendida y sin nada que hacer: «Todo al día» sería falso; el aviso de suspensión ya lo explica.
  if (tasks.length === 0 && suspended) return null;
  const t = await getTranslations({ locale, namespace: 'panel.today' });

  const textOf = (task: TodayTask): string => {
    switch (task.kind) {
      case 'EXPIRED_DECIDE':
        return task.daysLeft === null ? t('expiredNoDate', { title: task.title }) : t('expired', { title: task.title, days: task.daysLeft });
      case 'DEBT_OVERDUE':
        return t('debtOverdue');
      case 'CHARGEBACK_INFO':
        return t('chargebackInfo', { title: task.title, reference: `CB-${task.targetId}`, days: task.daysLeft });
      case 'EXEMPT_REJECTED':
        return t('exemptRejected', { title: task.title });
      case 'SIGN':
        return t(`sign${task.what}`, { title: task.title });
      case 'PAYOUT_REDO':
        return t('payoutRedo', { title: task.title });
      case 'CASH_PAYOUT':
        return t('cashPayout', { title: task.title, amount: formatCents(task.amountCents, locale) });
      case 'CASH_FUND':
        return t('cashFund', { amount: formatCents(task.amountCents, locale) });
      case 'CLOSING_SOON':
        return t('closingSoon', { title: task.title, days: task.daysLeft, amount: formatCents(task.missingCents, locale) });
      case 'SPONSORS':
        return task.daysLeft === null ? t('sponsors', { count: task.count }) : `${t('sponsors', { count: task.count })} ${t('sponsorsDeadline', { days: task.daysLeft })}`;
      case 'IDEAS_REVIEW':
        return t('ideas', { count: task.count });
      case 'IDEAS_ATTENTION':
        return t('ideasAttention', { count: task.count });
      case 'SPONSOR_PLACEMENT':
        return t('sponsorPlacement', { count: task.count });
      case 'SPONSOR_INVOICES':
        return t('sponsorInvoices', { count: task.count });
      case 'GATE_PIN':
        return t('gatePin', { title: task.title, days: task.daysLeft });
      case 'DOCUMENTS':
        return t(task.rejected ? 'documentsRejected' : 'documentsPending');
      case 'SECOND_SIGNER':
        return t(`secondSigner${task.state}`);
      case 'PHOTOS':
        return task.title === null ? t('photosMany', { count: task.count }) : t('photosOne', { title: task.title });
    }
  };

  return (
    <section aria-labelledby="today-title" className="korum-trust-vault flex flex-col gap-3 p-4 sm:p-5" data-testid="today-tasks">
      <h2 id="today-title" className="font-corp text-xl font-extrabold text-varsity-navy">
        {tasks.length === 0 ? t('allDone') : t('title')}
      </h2>
      {tasks.length === 0 ? (
        <p className="text-ink-soft">{t('allDoneBody')}</p>
      ) : (
        <ul className="flex flex-col divide-y-2 divide-varsity-navy/10">
          {tasks.map((task, index) => (
            <li key={`${task.kind}-${index}`} className="mobile-stack flex flex-col items-start gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4" data-testid={`today-task-${task.kind}`}>
              <p className="min-w-0 font-semibold text-varsity-navy tabular-nums">{textOf(task)}</p>
              <Link href={todayTaskHref(task, orgSlug)} className="tactile-btn shrink-0">
                {t(`cta.${task.kind}`)}
                <span className="sr-only">{`: ${textOf(task)}`}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
