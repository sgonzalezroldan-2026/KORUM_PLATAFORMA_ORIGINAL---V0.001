'use client';

import { useTranslations } from 'next-intl';
import { Icon } from '@/components/ui/icon';

/**
 * Acciones del pase (skill de taquilla §4): imprimir con una hoja limpia (`@media print` oculta todo lo demás) y enviarlo por WhatsApp, con el
 * aviso de que quien tenga el enlace puede usar la entrada (o gastar los vales, Sprint 5.14b). No salen al imprimir.
 */
export function PassActions({ title, url, vouchers = false }: { title: string; url: string; vouchers?: boolean }) {
  const t = useTranslations('portal.pass');
  const message = t(vouchers ? 'shareMessageVouchers' : 'shareMessage', { title, url });
  const buttonClass = 'inline-flex min-h-12 items-center justify-center gap-2 rounded-[var(--radius-control)] px-4 font-extrabold';

  return (
    <div role="group" aria-label={t(vouchers ? 'actionsVouchers' : 'actions')} className="space-y-2 print:hidden">
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => window.print()} className={`${buttonClass} bg-varsity-navy text-white hover:bg-varsity-navy-deep`}>
          <Icon name="printer" />
          {t('print')}
        </button>
        <a href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noopener noreferrer" className={`${buttonClass} bg-[#0f7a40] text-white`}>
          <Icon name="message" />
          {t('shareWhatsapp')}
        </a>
      </div>
      <p className="text-sm text-ink-soft">{t(vouchers ? 'shareWarningVouchers' : 'shareWarning')}</p>
    </div>
  );
}
