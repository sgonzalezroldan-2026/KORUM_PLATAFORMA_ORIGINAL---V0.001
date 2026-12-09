import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import type { PendingReviewReturnView } from '@/services/admin/chargeback-case-reviews.service';
import { ReviewReturnTransfer } from './chargeback-review';

const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;
const DAY = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

/**
 * Las transferencias que KORUM debe a una entidad tras revisar un contracargo a su favor (Sprint 5.20c3c, N35): lo que pagó, lo que su banco ya le devolvió, lo
 * que falta transferir y su cuenta verificada a medias, para reconocerla (la entera está en sus documentos). Debajo de cada una, marcarla hecha. Desde el Sprint
 * 5.20c3d, con su fecha límite (10 días hábiles, decisión 227), marcada como urgente cuando quedan 2 o menos.
 */
export async function PendingReviewReturns({ items, locale }: { items: PendingReviewReturnView[]; locale: Locale }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'admin.chargebacks.pendingReturns' }), getFormatter({ locale })]);
  if (items.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid="review-returns-empty">
        {t('empty')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-4" data-testid="review-returns">
      {items.map((item) => (
        <li key={item.reviewId} id={`transferencia-${item.reviewId}`} className="flex scroll-mt-24 flex-col gap-3 rounded-2xl border-2 border-amber-600/40 bg-white p-4" data-testid={`review-return-card-${item.reviewId}`}>
          <div className="flex flex-col gap-1">
            <h3 className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">{`${item.reference} · ${item.initiativeTitle}`}</h3>
            <Link href={`/admin/entidades/${item.organizationId}`} className="inline-flex min-h-11 w-fit items-center font-semibold text-varsity-navy underline">
              {item.organizationName}
            </Link>
          </div>
          <dl className="mobile-stack grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.debt')}</dt>
              <dd className="font-corp tabular-nums">{item.debtReference}</dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.reviewedAt')}</dt>
              <dd>{format.dateTime(new Date(item.reviewedAt), TIME)}</dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.dueDate')}</dt>
              <dd className={item.urgent ? 'font-bold text-red-900' : undefined} data-testid={`review-return-due-${item.reviewId}`}>
                {format.dateTime(new Date(`${item.dueDate}T12:00:00Z`), DAY)}
                {item.urgent ? <span className="ml-2 rounded-full bg-red-50 px-2 py-0.5 text-xs font-bold text-red-900 ring-1 ring-red-700/40">{t('urgent')}</span> : null}
              </dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.returnTotal')}</dt>
              <dd className="font-corp tabular-nums">
                <CurrencyText cents={item.returnCents} />
              </dd>
            </div>
            {item.offsetCents > 0 ? (
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.offset')}</dt>
                <dd className="font-corp tabular-nums">
                  <CurrencyText cents={item.offsetCents} />
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="font-bold text-varsity-navy">{t('fields.pending')}</dt>
              <dd className="font-corp text-lg font-extrabold tabular-nums text-varsity-navy" data-testid={`review-return-pending-${item.reviewId}`}>
                <CurrencyText cents={item.pendingCents} />
              </dd>
            </div>
            <div>
              <dt className="font-bold text-varsity-navy">{t(item.accountVerified ? 'fields.account' : 'fields.accountUnverified')}</dt>
              <dd className="font-corp tabular-nums">{item.ibanHint ?? t('accountNone')}</dd>
            </div>
          </dl>
          {item.accountVerified ? null : (
            <p className="rounded-xl border-2 border-red-700/40 bg-red-50 p-3 text-sm font-semibold text-red-900" data-testid={`review-return-unverified-${item.reviewId}`}>
              {t('accountNotVerified')}
            </p>
          )}
          <ReviewReturnTransfer reviewId={item.reviewId} reference={item.reference} pendingCents={item.pendingCents} organizationId={item.organizationId} />
        </li>
      ))}
    </ul>
  );
}
