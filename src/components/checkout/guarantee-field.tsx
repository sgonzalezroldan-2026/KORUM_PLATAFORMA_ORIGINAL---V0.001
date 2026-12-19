'use client';

import clsx from 'clsx';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { GUARANTEE_MAX_CENTS } from '@/core/checkout/checkout-limits';
import { isLocale } from '@/i18n/routing';
import { useMoney } from '@/components/portal/use-money';
import { parseTypedCents, type CheckoutDraft, type CheckoutOffer } from './checkout-draft';
import { Icon } from '@/components/ui/icon';
import { CHECKOUT_INPUT_CLASS, FieldError } from './checkout-fields';

/**
 * Aportación voluntaria a KORUM (Regla 03 §3, QA-F04): el check va **desmarcado** al abrir y el título muestra el importe que se sumaría. El
 * texto del punto (3) depende de si la entidad puede emitir certificado fiscal. El selector manual va desde 0 €: elegir un importe marca el
 * check y elegir 0 € lo desmarca, así que lo que se ve es siempre lo que se cobra.
 */
export function GuaranteeField({ offer, draft, update }: { offer: CheckoutOffer; draft: CheckoutDraft; update: (patch: Partial<CheckoutDraft>) => void }) {
  const t = useTranslations('portal.checkout.guarantee');
  const money = useMoney();
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const checkId = useId();
  const descriptionId = useId();
  const otherId = useId();
  const errorId = useId();
  const [adjusting, setAdjusting] = useState(draft.customGuarantee !== '' || draft.guaranteeCents !== offer.guarantee.suggestedCents);
  const typed = parseTypedCents(draft.customGuarantee, locale);
  const typedInvalid = draft.customGuarantee !== '' && (typed === null || typed > GUARANTEE_MAX_CENTS);

  function choose(cents: number) {
    update({ guaranteeCents: cents, guaranteeOn: cents > 0, customGuarantee: '' });
  }

  function type(text: string) {
    const cents = parseTypedCents(text, locale);
    if (cents === null || cents > GUARANTEE_MAX_CENTS) update({ customGuarantee: text, guaranteeOn: false });
    else update({ customGuarantee: text, guaranteeCents: cents, guaranteeOn: cents > 0 });
  }

  return (
    <div className="space-y-2.5 rounded-[var(--radius-control)] border border-s-[5px] border-varsity-line border-s-varsity-emerald bg-white p-4">
      <div className="flex items-start gap-3">
        <input
          id={checkId}
          type="checkbox"
          checked={draft.guaranteeOn}
          onChange={(event) => update({ guaranteeOn: event.target.checked, guaranteeCents: event.target.checked && draft.guaranteeCents === 0 ? offer.guarantee.suggestedCents : draft.guaranteeCents })}
          aria-describedby={descriptionId}
          className="korum-check korum-check-start text-emerald-700"
          data-testid="guarantee-check"
        />
        <div className="space-y-1">
          <label htmlFor={checkId} className="block cursor-pointer font-extrabold text-varsity-navy" data-testid="guarantee-title">
            {t('title', { amount: money(draft.guaranteeCents) })}
          </label>
          <p id={descriptionId} className="text-sm leading-relaxed text-ink" data-testid="guarantee-description">
            {offer.certificate ? t('descriptionCertificate') : t('descriptionReceipt')}
          </p>
        </div>
      </div>

      <div className="border-t border-varsity-line pt-2">
        <button type="button" onClick={() => setAdjusting((open) => !open)} aria-expanded={adjusting} className="inline-flex min-h-11 items-center gap-2 text-start text-sm font-bold text-varsity-navy underline underline-offset-2">
          <Icon name="sliders" size={16} />
          {t('adjust')}
        </button>
        {adjusting ? (
          <div className="space-y-2 pt-1">
            <fieldset>
              <legend className="sr-only">{t('legend')}</legend>
              <div className="grid grid-cols-4 gap-1.5">
                {offer.guarantee.choicesCents.map((cents) => {
                  const selected = draft.customGuarantee === '' && (draft.guaranteeOn ? draft.guaranteeCents === cents : cents === 0);
                  return (
                    <label
                      key={cents}
                      className={clsx(
                        'flex min-h-11 cursor-pointer items-center justify-center rounded-lg px-1 font-corp text-sm font-extrabold tabular-nums has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-varsity-gold-deep',
                        selected ? 'border-2 border-varsity-navy bg-varsity-navy text-white forced-colors:border-4 forced-colors:border-[Highlight]' : 'border-[1.5px] border-varsity-navy bg-white text-varsity-navy'
                      )}
                    >
                      <input type="radio" name="guarantee-amount" className="sr-only" checked={selected} onChange={() => choose(cents)} />
                      {money(cents)}
                    </label>
                  );
                })}
              </div>
            </fieldset>
            <label htmlFor={otherId} className="block text-sm font-bold text-varsity-navy">
              {t('otherLabel')}
            </label>
            <input
              id={otherId}
              inputMode="decimal"
              autoComplete="off"
              value={draft.customGuarantee}
              onChange={(event) => type(event.target.value)}
              aria-invalid={typedInvalid || undefined}
              aria-describedby={typedInvalid ? errorId : undefined}
              className={CHECKOUT_INPUT_CLASS}
            />
            <FieldError id={errorId} message={typedInvalid ? t('error', { max: money(GUARANTEE_MAX_CENTS) }) : null} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
