'use client';

import clsx from 'clsx';
import { useFormatter, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { changeSponsorModeAction, setSponsorThanksAction, type SponsorSettingsResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/sponsor-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import type { SponsorMode } from '@/core/sponsors/sponsorship-rules';
import type { SponsorSettingsView } from '@/services/sponsors/sponsor-mode.service';
import { useApprovalsNotice } from './approvals-notice';

/**
 * Comercios en los ajustes de la entidad (Sprint 5.16b, `#comercios`): el **modo** (donación, por defecto, o patrocinio con publicidad, que exige la declaración
 * de que la entidad puede facturar con IVA, primeras capas §10) y el **agradecimiento con el nombre** a los que donan. Cada cambio lo hace una persona firmante,
 * sin el Super-Admin; el del modo se avisa a quienes firman y los dos quedan en el registro de actividad. El Super-Admin lo ve en solo lectura.
 */

const MODES: readonly SponsorMode[] = ['DONATION', 'ADVERTISING'];
const FOR_PROFIT_MODES: readonly SponsorMode[] = ['ADVERTISING'];

function useSave() {
  const t = useTranslations('panel.settings.sponsors');
  const router = useRouter();
  const announce = useApprovalsNotice();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const save = (action: () => Promise<SponsorSettingsResult>, success: string) => {
    setError(null);
    startTransition(async () => {
      try {
        const result = await action();
        if (result.status === 'ERROR') setError(t(`errors.${result.reason}`));
        else {
          announce(success);
          router.refresh();
        }
      } catch {
        setError(t('errors.failed'));
      }
    });
  };
  return { error, pending, save };
}

function ModeForm({ orgSlug, settings, canEdit }: { orgSlug: string; settings: SponsorSettingsView; canEdit: boolean }) {
  const t = useTranslations('panel.settings.sponsors');
  const format = useFormatter();
  const ids = { legend: useId(), declaration: useId(), declarationHelp: useId(), saveHint: useId() };
  // Un colegio con ánimo de lucro solo tiene el modo publicidad (Sprint 5.22b, decisión 243): sin la opción de donación.
  const options = settings.forProfitSchool ? FOR_PROFIT_MODES : MODES;
  const [mode, setMode] = useState<SponsorMode>(settings.forProfitSchool ? 'ADVERTISING' : settings.mode);
  const [declares, setDeclares] = useState(false);
  const [declarationError, setDeclarationError] = useState(false);
  const { error, pending, save } = useSave();
  const toAdvertising = mode === 'ADVERTISING' && settings.mode === 'DONATION';

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (toAdvertising && !declares) {
      setDeclarationError(true);
      document.getElementById(ids.declaration)?.focus();
      return;
    }
    save(() => changeSponsorModeAction(orgSlug, { mode, declaresVatInvoicing: toAdvertising && declares }), t(`mode.saved.${mode}`));
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy/15 bg-white p-4" data-testid="sponsor-mode-form">
      <fieldset className="flex flex-col gap-2" aria-labelledby={ids.legend}>
        <legend id={ids.legend} className="font-corp font-extrabold text-varsity-navy">
          {t('mode.legend')}
        </legend>
        {settings.forProfitSchool ? <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950" data-testid="sponsor-for-profit-notice">{t(settings.mode !== 'ADVERTISING' ? 'forProfit.needsDeclaration' : settings.hasSponsorAnchor ? 'forProfit.ready' : 'forProfit.needsEvent')}</p> : null}
        {options.map((option) => (
          <label
            key={option}
            className={clsx('flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border-2 p-3 has-focus-visible:outline-3 has-focus-visible:outline-varsity-gold', mode === option ? 'border-varsity-navy bg-varsity-ivory' : 'border-stone-200 bg-white')}
          >
            <input type="radio" name="sponsor-mode" value={option} checked={mode === option} disabled={!canEdit || pending} onChange={() => setMode(option)} className="mt-1 size-5 accent-varsity-navy" />
            <span className="flex flex-col gap-0.5 text-sm">
              <span className="font-bold text-ink">
                {t(`mode.options.${option}.label`)}
                {settings.mode === option ? (
                  <>
                    <span className="sr-only">{' · '}</span>
                    <span className="ms-2 rounded-full bg-varsity-emerald px-2 py-0.5 text-xs font-extrabold text-white">{t('mode.current')}</span>
                  </>
                ) : null}
              </span>
              <span className="text-ink-soft">{t(`mode.options.${option}.help`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {settings.mode === 'ADVERTISING' && settings.vatDeclaredAt ? <p className="text-sm text-ink-soft">{t('mode.declaredOn', { date: format.dateTime(new Date(settings.vatDeclaredAt), { dateStyle: 'long', timeZone: 'Europe/Madrid' }) })}</p> : null}
      {toAdvertising ? (
        <div className="flex flex-col gap-1 rounded-xl border-2 border-amber-300 bg-amber-50 p-3">
          <div className="flex items-start gap-3">
            <input
              id={ids.declaration}
              type="checkbox"
              checked={declares}
              disabled={!canEdit || pending}
              onChange={(event) => {
                setDeclares(event.target.checked);
                setDeclarationError(false);
              }}
              aria-invalid={declarationError || undefined}
              aria-describedby={ids.declarationHelp}
              className="korum-check korum-check-start"
              data-testid="sponsor-vat-declaration"
            />
            <label htmlFor={ids.declaration} className="cursor-pointer text-sm font-semibold text-amber-950">
              {t('mode.declaration', { holder: settings.holder })}
            </label>
          </div>
          <p id={ids.declarationHelp} className="text-sm text-amber-950">
            {t('mode.declarationNotice')}
          </p>
          {declarationError ? (
            <p role="alert" className="text-sm font-bold text-red-800">
              {t('mode.declarationRequired')}
            </p>
          ) : null}
        </div>
      ) : null}
      {mode === 'DONATION' && settings.mode === 'ADVERTISING' ? <p className="rounded-xl bg-patio-cream p-3 text-sm text-ink">{t('mode.backToDonation')}</p> : null}
      {/* El colegio con ánimo de lucro ya en publicidad no tiene otro modo al que pasar: sin botón ni «Elige el otro modo» (decisión 243). */}
      {canEdit && !(settings.forProfitSchool && settings.mode === 'ADVERTISING') ? (
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={pending || mode === settings.mode} aria-describedby={mode === settings.mode && !pending ? ids.saveHint : undefined} className="tactile-btn self-start disabled:opacity-60">
            {pending ? t('saving') : t('mode.save')}
          </button>
          {mode === settings.mode && !pending ? <span id={ids.saveHint} className="text-sm text-ink-soft">{t('mode.noChanges')}</span> : null}
        </div>
      ) : null}
      {error ? <FormAlert>{error}</FormAlert> : null}
    </form>
  );
}

function ThanksForm({ orgSlug, settings, canEdit, canDisable }: { orgSlug: string; settings: SponsorSettingsView; canEdit: boolean; canDisable: boolean }) {
  const t = useTranslations('panel.settings.sponsors');
  const help = useId();
  const saveHint = useId();
  const [enabled, setEnabled] = useState(settings.thanksEnabled);
  const { error, pending, save } = useSave();

  // Con la entidad suspendida solo se puede retirar el agradecimiento (es retirar un texto público, condiciones para entidades §15.2).
  if (!canEdit && canDisable && settings.thanksEnabled) {
    return (
      <div className="flex flex-col gap-3 rounded-2xl border-2 border-emerald-300 bg-emerald-50/60 p-4" data-testid="sponsor-thanks-form">
        <p className="font-corp font-extrabold text-varsity-navy">{t('thanks.label')}</p>
        <p className="text-sm text-ink-soft">{t('thanks.help')}</p>
        <button type="button" onClick={() => save(() => setSponsorThanksAction(orgSlug, { enabled: false }), t('thanks.savedOff'))} disabled={pending} className="tactile-btn self-start disabled:opacity-60">
          {pending ? t('saving') : t('thanks.disableSuspended')}
        </button>
        {error ? <FormAlert>{error}</FormAlert> : null}
      </div>
    );
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save(() => setSponsorThanksAction(orgSlug, { enabled }), t(enabled ? 'thanks.savedOn' : 'thanks.savedOff'));
      }}
      className="flex flex-col gap-3 rounded-2xl border-2 border-emerald-300 bg-emerald-50/60 p-4"
      data-testid="sponsor-thanks-form"
    >
      <label className="flex min-h-11 cursor-pointer items-start gap-3">
        <input type="checkbox" checked={enabled} disabled={!canEdit || pending} onChange={(event) => setEnabled(event.target.checked)} aria-describedby={help} className="korum-check korum-check-start text-emerald-700" />
        <span className="font-corp font-extrabold text-varsity-navy">{t('thanks.label')}</span>
      </label>
      <p id={help} className="text-sm text-ink-soft">
        {t('thanks.help')}
      </p>
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={pending || enabled === settings.thanksEnabled} aria-describedby={enabled === settings.thanksEnabled && !pending ? saveHint : undefined} className="tactile-btn self-start disabled:opacity-60">
            {pending ? t('saving') : t('thanks.save')}
          </button>
          {enabled === settings.thanksEnabled && !pending ? <span id={saveHint} className="text-sm text-ink-soft">{t('thanks.noChanges')}</span> : null}
        </div>
      ) : null}
      {error ? <FormAlert>{error}</FormAlert> : null}
    </form>
  );
}

export function SponsorSettingsSection({ orgSlug, settings, canEdit, canDisableThanks = false }: { orgSlug: string; settings: SponsorSettingsView; canEdit: boolean; canDisableThanks?: boolean }) {
  return (
    <div className="flex flex-col gap-4">
      {/* Con `key`, si otra persona firmante cambia algo, cada formulario arranca de lo guardado al recargar. */}
      <ModeForm key={`mode:${settings.mode}`} orgSlug={orgSlug} settings={settings} canEdit={canEdit} />
      {/* El agradecimiento es para los comercios que donan: un colegio con ánimo de lucro no recibe donaciones (salvo un agradecimiento ya encendido, que puede apagar). */}
      {settings.forProfitSchool && !settings.thanksEnabled ? null : <ThanksForm key={`thanks:${settings.thanksEnabled}`} orgSlug={orgSlug} settings={settings} canEdit={canEdit} canDisable={canDisableThanks} />}
    </div>
  );
}
