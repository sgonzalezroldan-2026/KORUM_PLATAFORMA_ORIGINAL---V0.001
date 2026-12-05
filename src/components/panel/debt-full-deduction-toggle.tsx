'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';
import { setDebtFullDeductionAction, type DebtFullDeductionActionResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/debt-actions';
import { secondaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { useHydrated } from '@/components/ui/use-hydrated';
import { useRouter } from '@/i18n/navigation';

/**
 * «Descontad toda la deuda» (Sprint 5.20c2, decisión 202): la entidad pide que cada liquidación, también la entrega automática, descuente todo lo que pueda hasta
 * saldar lo que debe, en vez de solo la parte de su etapa. Se quita sola al saldarla. Con una liquidación pendiente de firma no se puede cambiar (cambiaría lo
 * que se descuenta de ella): se dice y el botón no se ofrece.
 */
export function DebtFullDeductionToggle({ orgSlug, on, payoutPending }: { orgSlug: string; on: boolean; payoutPending: boolean }) {
  const t = useTranslations('panel.payouts.debts.fullDeduction');
  const router = useRouter();
  const { toast } = useToast();
  const ready = useHydrated();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<DebtFullDeductionActionResult | null>(null);
  const [failed, setFailed] = useState(false);

  function toggle() {
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await setDebtFullDeductionAction(orgSlug, { on: !on });
        if (response.status === 'SAVED') {
          toast({ tone: 'success', title: t(response.on ? 'savedOn' : 'savedOff') });
          router.refresh();
          return;
        }
        // Otra persona ya la cambió: se recarga para enseñar lo que hay.
        if (response.reason === 'UNCHANGED') router.refresh();
        setResult(response);
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-varsity-navy/20 bg-white p-3" data-testid="debt-full-deduction">
      <p className="font-bold text-varsity-navy" data-testid="debt-full-deduction-state">
        {t(on ? 'stateOn' : 'stateOff')}
      </p>
      <p className="text-sm text-ink-soft">{t(on ? 'explainOn' : 'explainOff')}</p>
      {payoutPending ? (
        <p className="text-sm font-semibold text-amber-950" data-testid="debt-full-deduction-locked">
          {t('locked')}
        </p>
      ) : (
        <button type="button" className={`${secondaryButton} sm:w-fit`} disabled={pending || !ready} onClick={toggle} data-testid="debt-full-deduction-toggle">
          {pending ? t('saving') : t(on ? 'turnOff' : 'turnOn')}
        </button>
      )}
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('errors.FAILED')}
        </p>
      ) : result?.status === 'REJECTED' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid="debt-full-deduction-error">
          {t(`errors.${result.reason}`)}
        </p>
      ) : null}
    </div>
  );
}
