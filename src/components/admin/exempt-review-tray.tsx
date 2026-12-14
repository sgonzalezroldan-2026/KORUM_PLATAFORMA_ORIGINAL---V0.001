import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { reviewDaysLeft } from '@/core/studio/exempt-review-rules';
import { Link } from '@/i18n/navigation';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ExemptReviewTrayItem } from '@/services/admin/exempt-review-tray';
import { ExemptReviewDecision } from './exempt-review-decision';

/**
 * Bandeja de las campañas al 0 % por revisar (Sprint 5.18a3, decisiones 138 a 140). Cada tarjeta enseña lo que la entidad envió, tal cual: título, descripción,
 * categoría, meta, destino declarado, a quién se pagará, la fecha de la actividad y el justificante (si lo hay, se abre en una pestaña nueva con registro), con
 * cuántos días quedan antes de que se publique sola y las marcas de alerta (el candado de palabras saltó alguna vez, o ya se rechazó antes). Debajo, la decisión.
 */
export async function ExemptReviewTray({ items, locale, now }: { items: ExemptReviewTrayItem[]; locale: string; now: Date }) {
  const [t, tPurpose, format] = await Promise.all([getTranslations({ locale, namespace: 'admin.exemptReviews' }), getTranslations({ locale, namespace: 'panel.studio.exempt.purposes' }), getFormatter({ locale })]);
  if (items.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid="exempt-reviews-empty">
        <span aria-hidden="true">{'✨ '}</span>
        {t('empty')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-4" data-testid="exempt-reviews">
      {items.map((item) => {
        const days = reviewDaysLeft(new Date(item.deadlineAt), now);
        const evidenceHref = item.evidenceFileId ? `/api/panel/campana-justificante/${item.evidenceFileId}?${new URLSearchParams({ orgSlug: item.organizationSlug }).toString()}` : null;
        return (
          <li key={item.reviewId} className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid={`exempt-review-${item.reviewId}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <h3 className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">{item.title}</h3>
                <Link href={`/admin/entidades/${item.organizationId}`} className="inline-flex min-h-11 w-fit items-center font-semibold text-varsity-navy underline">
                  {item.organizationName}
                </Link>
              </div>
              <p className={`rounded-full px-3 py-1 text-sm font-bold ${days <= 1 ? 'bg-red-100 text-red-950' : 'bg-amber-100 text-amber-950'}`}>
                <span aria-hidden="true">{'⏳ '}</span>
                {days === 0 ? t('dueToday') : t('daysLeft', { count: days })}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 text-sm">
              {evidenceHref ? <span className="rounded-full bg-emerald-100 px-3 py-1 font-bold text-emerald-950">{`📎 ${t('withEvidence')}`}</span> : <span className="rounded-full bg-slate-100 px-3 py-1 font-semibold text-ink-soft">{t('withoutEvidence')}</span>}
              {item.lockTriggered ? <span className="rounded-full bg-amber-100 px-3 py-1 font-bold text-amber-950">{`⚠️ ${t('lockTriggered')}`}</span> : null}
              {item.previousRejections > 0 ? <span className="rounded-full bg-red-100 px-3 py-1 font-bold text-red-950">{`↩️ ${t('previousRejections', { count: item.previousRejections })}`}</span> : null}
            </div>
            <dl className="mobile-stack grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.category')}</dt>
                <dd>{item.category}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.goal')}</dt>
                <dd>
                  <CurrencyText cents={item.goalCents} />
                </dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.purpose')}</dt>
                <dd>{tPurpose(item.purposeType as 'TRIP_OR_CAMP')}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.payee')}</dt>
                <dd className="wrap-anywhere">{item.payeeName}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.activity')}</dt>
                <dd>{item.activityOn ? format.dateTime(new Date(`${item.activityOn}T12:00:00Z`), { dateStyle: 'long', timeZone: 'Europe/Madrid' }) : t('fields.noDate')}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.submitted')}</dt>
                <dd>{format.dateTime(new Date(item.submittedAt), MADRID_DATE_TIME)}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="font-bold text-varsity-navy">{t('fields.description')}</dt>
                <dd className="whitespace-pre-line wrap-anywhere">{item.description}</dd>
              </div>
              {evidenceHref ? (
                <div className="sm:col-span-2">
                  <dt className="sr-only">{t('fields.evidence')}</dt>
                  <dd>
                    <a href={evidenceHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4" data-testid={`exempt-evidence-${item.reviewId}`}>
                      <span aria-hidden="true">{'📎 '}</span>
                      {t('openEvidence')}
                    </a>
                  </dd>
                </div>
              ) : null}
            </dl>
            <p className="text-sm text-ink-soft">{t('autoNote', { date: format.dateTime(new Date(item.deadlineAt), { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' }) })}</p>
            {/* Pasado su plazo ya no se decide (H3): la tarea diaria la publica sola en su próxima pasada. */}
            {new Date(item.deadlineAt) <= now ? (
              <p className="rounded-xl bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid={`exempt-expired-${item.reviewId}`}>
                {t('expiredNote')}
              </p>
            ) : (
              <ExemptReviewDecision reviewId={item.reviewId} title={item.title} />
            )}
          </li>
        );
      })}
    </ul>
  );
}
