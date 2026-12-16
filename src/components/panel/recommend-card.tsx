'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { whatsappShareUrl } from '@/core/public/whatsapp';

/**
 * «¿Conocéis otro AMPA o club al que le vendría bien?» (Sprint 5.25c, R-25): el código, un mensaje listo para enviar y dos formas de mandarlo. Nada se envía solo:
 * WhatsApp abre con el mensaje escrito y la persona decide. El enlace va dentro del mensaje.
 */
export function RecommendCard({ code, message, link, achievementUrl }: { code: string; message: string; link: string; achievementUrl: string | null }) {
  const t = useTranslations('panel.recommend');
  const [notice, setNotice] = useState('');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${message} ${link}`);
      setNotice(t('copied'));
    } catch {
      setNotice(t('copyFailed'));
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid="recommend-card">
      <p className="text-sm text-ink-soft">{t('intro')}</p>
      <p className="font-bold text-varsity-navy">
        {t('codeLabel')}{' '}
        <span className="font-corp text-lg font-extrabold tabular-nums tracking-wide" data-testid="referral-code">
          {code}
        </span>
      </p>
      <label className="flex flex-col gap-1">
        <span className="text-sm font-bold text-varsity-navy">{t('messageLabel')}</span>
        <textarea readOnly rows={5} value={`${message} ${link}`} className="w-full rounded-xl border-2 border-varsity-navy/30 bg-white p-3 text-sm" onFocus={(event) => event.currentTarget.select()} />
      </label>
      <div className="mobile-stack flex flex-col gap-2 md:flex-row md:flex-wrap">
        <button type="button" onClick={() => void copy()} className="inline-flex min-h-11 items-center justify-center rounded-xl bg-varsity-navy px-4 font-extrabold text-white hover:bg-varsity-navy-deep">
          {t('copy')}
        </button>
        <a href={whatsappShareUrl(message, link)} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center justify-center rounded-xl bg-emerald-700 px-4 font-extrabold text-white hover:bg-emerald-800">
          {t('whatsapp')}
          <span className="sr-only">{` (${t('newTab')})`}</span>
        </a>
        {achievementUrl ? (
          <a href={achievementUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-varsity-navy px-4 font-extrabold text-varsity-navy">
            {t('seeAchievement')}
            <span className="sr-only">{` (${t('newTab')})`}</span>
          </a>
        ) : null}
      </div>
      <p role="status" className="min-h-6 text-sm font-semibold text-varsity-emerald">
        {notice}
      </p>
    </div>
  );
}
