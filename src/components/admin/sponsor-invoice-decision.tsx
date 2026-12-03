'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { decideSponsorInvoiceAction, type SponsorInvoiceActionResult } from '@/app/[locale]/(superadmin)/admin/actions';
import { useToast } from '@/components/ui/toast-provider';
import { Link, useRouter } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';

const BUTTON = 'min-h-11 rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy hover:bg-varsity-navy/5 disabled:opacity-60';

type Decision = 'VOID' | 'KEEP';

/**
 * Factura de la gestión de un comercio con contracargo (Sprint 5.20b, decisiones 27 y 182): se mantiene salvo que el banco indique fraude. El Super-Admin elige y
 * confirma; pide su segundo factor reciente y queda en la auditoría. Al anularla sale la rectificativa y la gestión deja de ser ingreso con su IVA.
 */
export function SponsorInvoiceDecision({ alertId, describedBy }: { alertId: string; describedBy?: string }) {
  const t = useTranslations('admin.alerts.sponsorInvoice');
  const ta = useTranslations('admin.alerts');
  const locale = useLocale() as Locale;
  const router = useRouter();
  const { toast } = useToast();
  const groupId = useId();
  const [choice, setChoice] = useState<Decision | null>(null);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<SponsorInvoiceActionResult | null>(null);
  const [failed, setFailed] = useState(false);

  const submit = () =>
    startTransition(async () => {
      if (!choice) return;
      setFailed(false);
      try {
        const outcome = await decideSponsorInvoiceAction({ alertId, decision: choice });
        setResult(outcome);
        if (outcome.status === 'DONE') {
          toast({ tone: 'success', title: t(choice === 'VOID' ? 'doneVoid' : 'doneKeep') });
          router.refresh();
          document.getElementById('admin-alerts')?.focus();
        }
      } catch {
        setFailed(true);
      }
    });

  return (
    <details className="rounded-xl border-2 border-varsity-navy/20 bg-white p-3" data-testid="sponsor-invoice-decision">
      <summary className="min-h-11 cursor-pointer font-bold text-varsity-navy" aria-describedby={describedBy}>
        {t('summary')}
      </summary>
      <fieldset className="mt-3 flex flex-col gap-2">
        <legend className="text-sm text-ink-soft">{t('legend')}</legend>
        {(['KEEP', 'VOID'] as const).map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-2">
            <input type="radio" name={`${groupId}-decision`} value={value} checked={choice === value} onChange={() => setChoice(value)} className="mt-1 size-5" data-testid={`sponsor-invoice-${value}`} />
            <span>
              <span className="block font-semibold">{t(`${value}.label`)}</span>
              <span className="block text-sm text-ink-soft">{t(`${value}.hint`)}</span>
            </span>
          </label>
        ))}
        <button type="button" onClick={submit} disabled={choice === null || pending} className={BUTTON} data-testid="sponsor-invoice-submit">
          {pending ? t('saving') : t('save')}
        </button>
        {failed ? (
          <p role="alert" className="text-sm font-semibold text-red-900">
            {ta('failed')}
          </p>
        ) : null}
        {result && result.status !== 'DONE' ? (
          <p role="alert" className="text-sm font-semibold text-red-900">
            {t(`outcome.${result.status}`)}
            {result.status === 'REAUTH_REQUIRED' ? (
              <>
                {' '}
                <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin') } }} className="inline-flex min-h-11 items-center underline">
                  {ta('reauthLink')}
                </Link>
              </>
            ) : null}
          </p>
        ) : null}
      </fieldset>
    </details>
  );
}
