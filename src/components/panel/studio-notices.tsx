'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { RefObject } from 'react';
import { EXEMPT_REVIEW_DAYS } from '@/core/studio/exempt-review-rules';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { absoluteUrl } from '@/lib/seo/marketing-routes';

/**
 * Avisos del Estudio tras publicar (Sprint 4.3; compartir por WhatsApp, Sprint 5.5b) y tras enviar una campaña al 0 % a la revisión de KORUM (Sprint 5.18a3).
 * Separados de `studio-workbench.tsx` para aligerarlo (Regla 04 §3).
 */

const linkClass = 'inline-flex min-h-11 items-center font-bold underline underline-offset-4';

export function StudioPublishedNotice({ publishedRef, walletId, posterHref, publicHref, shareText, title }: { publishedRef: RefObject<HTMLDivElement | null>; walletId: string; posterHref: string | null; publicHref: string | null; shareText?: string; title: string }) {
  const t = useTranslations('panel.studio');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  return (
    <div ref={publishedRef} tabIndex={-1} role="status" className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-emerald bg-emerald-50 p-4 text-emerald-950" data-testid="studio-published">
      <p className="font-corp text-lg font-extrabold">{t('published.title', { wallet: walletId })}</p>
      <p className="text-sm">{t('published.body')}</p>
      <div className="flex flex-wrap gap-x-5">
        {posterHref ? (
          <Link href={posterHref} className={linkClass} data-testid="published-poster-link">
            <span aria-hidden="true">{'🖨️ '}</span>
            {t('links.poster')}
          </Link>
        ) : null}
        {publicHref ? (
          <Link href={publicHref} className={linkClass}>
            {t('links.public')}
          </Link>
        ) : null}
      </div>
      {publicHref ? (
        // Compartir al momento, que es cuando más se comparte (Sprint 5.5b, heredado del 4.3): la tarjeta de WhatsApp de la ficha ya lleva el avance.
        <a
          href={`https://wa.me/?text=${encodeURIComponent(shareText ?? t('published.whatsappText', { title, url: absoluteUrl(locale, publicHref) }))}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 w-fit items-center gap-2 rounded-xl bg-[#0f7a40] px-4 font-bold text-white hover:bg-[#0b5f31]"
          data-testid="published-whatsapp-link"
        >
          <span aria-hidden="true">{'📲'}</span>
          {t('published.whatsapp')}
        </a>
      ) : null}
    </div>
  );
}

export function StudioSubmittedNotice() {
  const t = useTranslations('panel.studio');
  return (
    <div role="status" className="flex flex-col gap-1 rounded-2xl border-2 border-varsity-gold bg-amber-50 p-4 text-amber-950" data-testid="studio-submitted">
      <p className="font-corp text-lg font-extrabold">
        <span aria-hidden="true">{'📨 '}</span>
        {t('submitted.title')}
      </p>
      <p className="text-sm">{t('submitted.body', { days: EXEMPT_REVIEW_DAYS })}</p>
    </div>
  );
}
