'use client';

import { useLocale, useTranslations } from 'next-intl';
import { formatCents } from '@/core/finance/money';
import { provinceByPostalCode } from '@/core/onboarding/provinces';
import { REFERRAL_INPUT_MAX } from '@/core/entity/referral-rules';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { LEGAL_FORMS_BY_VERTICAL, VERTICALS, type CONTENT_LOCALES } from '@/core/onboarding/registration-rules';
import type { Locale } from '@/i18n/routing';
import { FirstLayer, FirstLayerLink } from '@/components/legal/first-layer';
import { legalPathOf } from '@/core/legal/legal-catalog';
import type { RegistrationLegalVersions } from '@/core/onboarding/community-registration';
import type { ReactNode, Ref } from 'react';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { CheckboxField, Field, FormAlert, primaryButton, SelectField } from './auth-ui';

/**
 * Los tres pasos del alta (ARQUITECTURA_LANDING §3). Solo dibujan y avisan: las reglas viven en `registration-rules.ts` y el servidor las
 * vuelve a aplicar. Los errores llegan por campo (`errors['director.email']`).
 */

export interface SignerDraft {
  name: string;
  email: string;
  roleLabel: string;
}

export interface RegistrationDraft {
  vertical: (typeof VERTICALS)[number];
  name: string;
  slug: string;
  city: string;
  postalCode: string;
  /** Calle y número del domicilio fiscal (opcional en el alta, decisión 183). */
  fiscalAddress: string;
  legalName: string;
  legalForm: string;
  centerOwnership: string;
  ley49: boolean;
  contentLocale: (typeof CONTENT_LOCALES)[number];
  publicIndexing: boolean;
  noReminders: boolean;
  director: SignerDraft & { phone: string; password: string; passwordRepeat: string };
  /** Dos personas (por defecto) o solo quien da de alta la entidad (decisión 95). */
  signatureMode: 'DOUBLE' | 'SINGLE';
  cosigner: SignerDraft;
  singleSignatureConfirmed: boolean;
  representationDeclared: boolean;
  /** Código de quien os recomendó (opcional): llega puesto si se entró por su enlace. */
  referralCode: string;
}

export interface StepProps {
  draft: RegistrationDraft;
  errors: Readonly<Record<string, string>>;
  update: (patch: Partial<RegistrationDraft>) => void;
}

const VERTICAL_ICON = { SCHOOL: '🏫', SPORTS_CLUB: '⚽', CULTURAL: '🎭' } as const;

export function CommunityStep({ draft, errors, update, appHost }: StepProps & { appHost: string }) {
  const t = useTranslations('registration');
  const school = draft.vertical === 'SCHOOL';
  const ownerLocked = draft.legalForm === 'SCHOOL_OWNER';
  // La provincia sale del código postal: se enseña para que un número mal tecleado se vea.
  const province = draft.postalCode.length >= 2 ? provinceByPostalCode(draft.postalCode) : undefined;
  return (
    <div className="flex flex-col gap-5">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 font-bold text-varsity-navy">{t('vertical.label')}</legend>
        <div className="mobile-stack grid gap-2 md:grid-cols-3">
          {VERTICALS.map((vertical) => (
            <label key={vertical} className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border-2 p-3 font-semibold ${draft.vertical === vertical ? 'border-varsity-emerald bg-emerald-50' : 'border-varsity-navy/30 bg-white'}`}>
              <input type="radio" name="vertical" value={vertical} checked={draft.vertical === vertical} onChange={() => update({ vertical })} className="size-5 accent-varsity-emerald" />
              <span aria-hidden="true">{VERTICAL_ICON[vertical]}</span>
              {t(`vertical.${vertical}`)}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="mobile-stack grid gap-4 md:grid-cols-2">
        <Field label={t('fields.name')} hint={t('hints.name')} value={draft.name} error={errors.name} onChange={(event) => update({ name: event.target.value })} required maxLength={80} />
        <Field label={t('fields.slug')} hint={t('hints.slug', { url: `${appHost}/${draft.slug || '…'}` })} value={draft.slug} error={errors.slug} onChange={(event) => update({ slug: event.target.value.toLowerCase() })} required maxLength={40} autoCapitalize="none" spellCheck={false} />
        <Field label={t('fields.postalCode')} hint={province ? t('hints.province', { province: province.name }) : t('hints.postalCode')} value={draft.postalCode} error={errors.postalCode} onChange={(event) => update({ postalCode: event.target.value.replace(/\D/g, '').slice(0, 5) })} required inputMode="numeric" autoComplete="postal-code" />
        <Field label={t('fields.city')} value={draft.city} error={errors.city} onChange={(event) => update({ city: event.target.value })} required maxLength={60} autoComplete="address-level2" />
        <Field label={t('fields.fiscalAddress')} hint={t('hints.fiscalAddress')} value={draft.fiscalAddress} error={errors.fiscalAddress} onChange={(event) => update({ fiscalAddress: event.target.value })} maxLength={200} autoComplete="street-address" />
      </div>

      <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('legalTitle')}</h3>
      <p className="text-sm text-ink-soft">{ownerLocked ? t('legalIntroSchoolOwner') : t('legalIntro')}</p>
      <div className="mobile-stack grid gap-4 md:grid-cols-2">
        <Field label={t('fields.legalName')} hint={t('hints.legalName')} value={draft.legalName} error={errors.legalName} onChange={(event) => update({ legalName: event.target.value })} required maxLength={120} />
        <SelectField
          label={t('fields.legalForm')}
          // Quién elige la opción del titular con ánimo de lucro y quién no (Sprint 5.22b, decisión 242): una fundación o una congregación titular no lo es.
          hint={school ? t('hints.legalFormOwner') : undefined}
          value={draft.legalForm}
          error={errors.legalForm}
          onChange={(event) => update({ legalForm: event.target.value, ...(event.target.value === 'SCHOOL_OWNER' ? { ley49: false } : {}) })}
          options={LEGAL_FORMS_BY_VERTICAL[draft.vertical].map((form) => ({ value: form, label: t(`legalForm.${form}`) }))}
        />
        {school ? (
          <SelectField
            label={t('fields.centerOwnership')}
            hint={draft.centerOwnership === 'PUBLIC' ? t('hints.publicSchool') : undefined}
            value={draft.centerOwnership}
            error={errors.centerOwnership}
            onChange={(event) => update({ centerOwnership: event.target.value })}
            options={['PUBLIC', 'CONCERTED', 'PRIVATE'].map((ownership) => ({ value: ownership, label: t(`ownership.${ownership}`) }))}
          />
        ) : null}
      </div>
      <CheckboxField label={t('fields.ley49')} hint={ownerLocked ? t('hints.ley49Owner') : t('hints.ley49')} checked={draft.ley49} disabled={ownerLocked} error={errors.ley49} onChange={(event) => update({ ley49: event.target.checked })} />

      <Field label={t('fields.referralCode')} hint={t('hints.referralCode')} value={draft.referralCode} error={errors.referralCode} onChange={(event) => update({ referralCode: event.target.value })} maxLength={REFERRAL_INPUT_MAX} autoCapitalize="characters" autoComplete="off" spellCheck={false} />

      <p className="rounded-xl bg-patio-cream p-3 text-sm text-ink-soft" data-testid="registration-public-defaults">
        {t('publicDefaults', { language: t(`contentLocale.${draft.contentLocale}`) })}
      </p>
    </div>
  );
}

function SignerFields({ who, draft, errors, update }: { who: 'director' | 'cosigner' } & StepProps) {
  const t = useTranslations('registration');
  const signer = draft[who];
  const set = (patch: Partial<RegistrationDraft['director']>) => update({ [who]: { ...signer, ...patch } } as Partial<RegistrationDraft>);
  const error = (field: string) => errors[`${who}.${field}`];
  return (
    <fieldset className="korum-notebook-sheet flex flex-col gap-4">
      <legend className="font-corp text-lg font-extrabold text-varsity-navy">{who === 'director' && draft.signatureMode === 'SINGLE' ? t('signers.directorTitleSingle') : t(`signers.${who}Title`)}</legend>
      <p className="text-sm text-ink-soft">{t(`signers.${who}Intro`)}</p>
      <Field label={t('fields.roleLabel')} hint={t('hints.roleLabel')} value={signer.roleLabel} error={error('roleLabel')} onChange={(event) => set({ roleLabel: event.target.value })} required maxLength={60} />
      <Field label={t('fields.personName')} value={signer.name} error={error('name')} onChange={(event) => set({ name: event.target.value })} required maxLength={80} autoComplete={who === 'director' ? 'name' : 'off'} />
      <Field label={t('fields.email')} type="email" value={signer.email} error={error('email')} onChange={(event) => set({ email: event.target.value })} required autoComplete={who === 'director' ? 'email' : 'off'} />
      {who === 'director' ? (
        <>
          {/* Solo el de quien dirige: es el teléfono de contacto de la entidad. El de la segunda firma no se guardaba y ya no se pide (R-15). */}
          <Field label={t('fields.phone')} type="tel" value={draft.director.phone} error={error('phone')} onChange={(event) => set({ phone: event.target.value })} required autoComplete="tel" />
          <Field label={t('fields.password')} hint={t('hints.password')} type="password" value={draft.director.password} error={error('password')} onChange={(event) => set({ password: event.target.value })} required minLength={12} maxLength={128} autoComplete="new-password" />
          <Field label={t('fields.passwordRepeat')} type="password" value={draft.director.passwordRepeat} error={error('passwordRepeat')} onChange={(event) => set({ passwordRepeat: event.target.value })} required autoComplete="new-password" />
        </>
      ) : null}
    </fieldset>
  );
}

/**
 * Cuántas personas firman (decisión 95): dos por defecto; con una sola, el bloque de la segunda persona desaparece y se pide la misma confirmación que en el
 * panel al cambiar de modo. Se puede cambiar después en Ajustes.
 */
function SignatureModeChoice({ draft, errors, update }: StepProps) {
  const t = useTranslations('registration');
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 font-bold text-varsity-navy">{t('signers.modeLegend')}</legend>
      <div className="mobile-stack grid gap-2 md:grid-cols-2">
        {(['DOUBLE', 'SINGLE'] as const).map((mode) => (
          <label key={mode} className={`flex min-h-14 cursor-pointer items-start gap-3 rounded-xl border-2 p-3 ${draft.signatureMode === mode ? 'border-varsity-emerald bg-emerald-50' : 'border-varsity-navy/30 bg-white'}`}>
            <input type="radio" name="signatureMode" value={mode} checked={draft.signatureMode === mode} onChange={() => update({ signatureMode: mode, singleSignatureConfirmed: false })} className="mt-0.5 size-5 shrink-0 accent-varsity-emerald" data-testid={`registration-mode-${mode}`} />
            <span>
              <span className="block font-semibold">{t(`signers.mode.${mode}.label`)}</span>
              <span className="block text-sm text-ink-soft">{t(`signers.mode.${mode}.hint`)}</span>
            </span>
          </label>
        ))}
      </div>
      {draft.signatureMode === 'SINGLE' ? (
        <CheckboxField label={t('fields.singleSignatureConfirmed')} checked={draft.singleSignatureConfirmed} error={errors.singleSignatureConfirmed} onChange={(event) => update({ singleSignatureConfirmed: event.target.checked })} required />
      ) : null}
    </fieldset>
  );
}

export function SignersStep(props: StepProps) {
  const t = useTranslations('registration');
  const single = props.draft.signatureMode === 'SINGLE';
  return (
    <div className="flex flex-col gap-5">
      <p className="text-ink-soft">{t('signers.intro')}</p>
      <SignatureModeChoice {...props} />
      <div className={single ? 'flex flex-col gap-5' : 'mobile-stack grid gap-5 lg:grid-cols-2'}>
        <SignerFields who="director" {...props} />
        {single ? null : <SignerFields who="cosigner" {...props} />}
      </div>
    </div>
  );
}

/**
 * Confirmación de lo aceptado al terminar el alta (LSSI, art. 28; auditoría legal del 5.10a): qué versión de cada texto, en qué idioma y cuándo, con el enlace a esa
 * versión exacta. Se puede guardar o imprimir con la página.
 */
/** Enlace a una versión exacta de un texto, en su idioma, en otra pestaña. */
function VersionLink({ document, text, newTab, children }: { document: 'condiciones-entidades' | 'contrato-de-encargo'; text: RegistrationLegalVersions['entityTerms']; newTab: string; children: ReactNode }) {
  return (
    <a href={`${localizedPath(text.locale, legalPathOf(document))}?version=${encodeURIComponent(text.version)}`} target="_blank" rel="noopener" className="font-semibold text-varsity-navy underline underline-offset-4">
      {children}
      <span className="sr-only">{` (${newTab})`}</span>
    </a>
  );
}

export function AcceptedLegal({ legal, acceptedAt }: { legal: RegistrationLegalVersions; acceptedAt: string }) {
  const t = useTranslations('registration');
  const locale = useLocale() as Locale;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(new Date(acceptedAt));
  return (
    <p className="text-sm text-ink" data-testid="registration-accepted">
      {t.rich('verify.accepted', {
        terms: (chunks) => <VersionLink document="condiciones-entidades" text={legal.entityTerms} newTab={t('firstLayer.newTab')}>{chunks}</VersionLink>,
        contract: (chunks) => <VersionLink document="contrato-de-encargo" text={legal.processingContract} newTab={t('firstLayer.newTab')}>{chunks}</VersionLink>, termsVersion: legal.entityTerms.version, contractVersion: legal.processingContract.version, date })}
    </p>
  );
}

/**
 * Pantalla final del alta cuando la cuenta de quien dirige ya estaba verificada (no hay código que pedir): confirma lo aceptado y lleva, con un botón, a la verificación en
 * dos pasos (prerrevisión legal del 5.10a: sin ella, esta persona no veía nunca la confirmación).
 */
export function RegistrationReady({ ref, name, cosigner, result }: { ref?: Ref<HTMLHeadingElement>; name: string; cosigner: string | null; result: { slug: string; legal: RegistrationLegalVersions; acceptedAt: string } }) {
  const t = useTranslations('registration');
  const locale = useLocale() as Locale;
  const next = localizedPath(locale, `/panel/${result.slug}?bienvenida=1`);
  return (
    <div className="flex flex-col gap-4">
      <h2 id="verify-title" ref={ref} tabIndex={-1} className="font-joy text-2xl font-bold text-varsity-navy">
        {t('verify.title', { name })}
      </h2>
      <FormAlert tone="success">{cosigner === null ? t('verify.createdExistingSingle') : t('verify.createdExisting', { cosigner })}</FormAlert>
      <AcceptedLegal legal={result.legal} acceptedAt={result.acceptedAt} />
      <a href={`${localizedPath(locale, '/acceso/doble-factor')}?next=${encodeURIComponent(next)}`} className={`${primaryButton} inline-flex items-center`} data-testid="registration-continue">
        {t('verify.continue')}
      </a>
    </div>
  );
}

/** Datos de KORUM que cita la primera capa (`platform.company`): si aún no están en la consola, la frase se dice sin ellos. */
export interface LegalContact {
  company: string | null;
  privacyEmail: string | null;
}

export type ExemptTerms = { months: string; capPct: string; cap: string };

export function ActivationStep({ draft, errors, update, exemptLimitCents, exemptTerms, groupCount, legalContact }: StepProps & { exemptLimitCents: number; exemptTerms: ExemptTerms; groupCount: number; legalContact: LegalContact }) {
  const t = useTranslations('registration');
  const locale = useLocale() as Locale;
  // Un colegio con ánimo de lucro no publica campañas con presupuesto: no tiene importe sin comisión ni habla de metas (Sprint 5.24a, N133).
  const forProfit = isForProfitSchool(draft.legalForm);
  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="activation-summary" className="korum-trust-vault flex flex-col gap-3 p-5">
        <h3 id="activation-summary" className="font-corp text-lg font-extrabold text-varsity-navy">
          {t('activation.title', { name: draft.name })}
        </h3>
        <ul className="flex list-disc flex-col gap-2 ps-5">
          {forProfit ? null : <li>{t.rich('activation.exempt', { amount: formatCents(exemptLimitCents, locale), months: exemptTerms.months, capPct: exemptTerms.capPct, cap: exemptTerms.cap, strong: (chunks) => <strong className="font-corp tabular-nums text-varsity-emerald">{chunks}</strong> })}</li>}
          <li>{t('activation.groups', { count: groupCount, vertical: t(`vertical.${draft.vertical}`) })}</li>
          <li>{draft.signatureMode === 'SINGLE' ? t('activation.signersSingle', { director: draft.director.roleLabel }) : t('activation.signers', { director: draft.director.roleLabel, cosigner: draft.cosigner.roleLabel })}</li>
          <li>{forProfit ? t('activation.kybSchoolOwner') : t('activation.kyb')}</li>
        </ul>
        <p className="text-sm text-ink-soft">{forProfit ? t('activation.moneySchoolOwner') : t('activation.money')}</p>
      </section>
      <CheckboxField label={t('fields.representationDeclared', { legalName: draft.legalName })} checked={draft.representationDeclared} error={errors.representationDeclared} onChange={(event) => update({ representationDeclared: event.target.checked })} required />
      <CheckboxField label={t('fields.noReminders')} hint={t('fields.noRemindersHint')} checked={draft.noReminders} onChange={(event) => update({ noReminders: event.target.checked })} />
      {/* Primera capa del alta (primeras capas §4): al crear la entidad se aceptan sus condiciones y el contrato de encargo, junto al botón. */}
      <FirstLayer
        testId="registration-first-layer"
        line={t.rich('firstLayer.line', {
          terms: (chunks) => <FirstLayerLink href={legalPathOf('condiciones-entidades')} newTab={t('firstLayer.newTab')}>{chunks}</FirstLayerLink>,
          contract: (chunks) => <FirstLayerLink href={legalPathOf('contrato-de-encargo')} newTab={t('firstLayer.newTab')}>{chunks}</FirstLayerLink>,
          rights: (chunks) => <FirstLayerLink href={legalPathOf('privacidad')} newTab={t('firstLayer.newTab')}>{chunks}</FirstLayerLink>
        })}
        summary={t('firstLayer.summary')}
        items={(['who', 'why', 'recipients', 'others', 'rights'] as const).map((key) => t.rich(`firstLayer.items.${key}`, { company: legalContact.company ?? 'none', email: legalContact.privacyEmail ?? 'none', strong: (chunks) => <strong>{chunks}</strong> }))}
        privacyLabel={t('firstLayer.privacy')}
        newTab={t('firstLayer.newTab')}
      />
    </div>
  );
}
