'use client';

import { useTranslations } from 'next-intl';
import { useId, type ReactNode, type Ref } from 'react';
import { FormAlert } from '@/components/auth/auth-ui';
import { FirstLayerLink } from '@/components/legal/first-layer';
import { legalPathOf } from '@/core/legal/legal-catalog';
import type { KybHolder } from '@/core/panel/entity-settings-rules';
import type { KybOtherSigner } from '@/services/panel/entity-settings-data';

export interface KybHolderDraft {
  holder: KybHolder | null;
  /** Con `OTHER_SIGNER`: la cuenta de la otra persona firmante elegida. */
  holderUserId: string | null;
  thirdPartyInformed: boolean;
}

export const EMPTY_HOLDER: KybHolderDraft = { holder: null, holderUserId: null, thirdPartyInformed: false };

/** El borrador está completo para subir (el servidor lo vuelve a comprobar). */
export const holderReady = (draft: KybHolderDraft): boolean =>
  draft.holder === 'SELF' || (draft.holder === 'OTHER_SIGNER' && draft.holderUserId !== null) || (draft.holder === 'THIRD_PARTY' && draft.thirdPartyInformed);

/** Los campos que viajan con el fichero a `/api/panel/documentos`. */
export function appendHolder(data: FormData, draft: KybHolderDraft): void {
  if (draft.holder === null) return;
  data.set('holder', draft.holder);
  if (draft.holder === 'OTHER_SIGNER' && draft.holderUserId) data.set('holderUserId', draft.holderUserId);
  if (draft.holder === 'THIRD_PARTY' && draft.thirdPartyInformed) data.set('thirdPartyInformed', 'true');
}

/**
 * «¿De quién es este documento?» al subir el documento de identidad de quien representa (decisión 92, `L-042`; política de privacidad §3.9). Si es de la otra
 * persona firmante, le llega un email; si es de alguien que no firma en KORUM, quien lo sube declara que la ha avisado. Se dice antes de subirlo quién podrá abrirlo.
 */
export function KybHolderChoice({ value, onChange, otherSigners, error, ref }: { value: KybHolderDraft; onChange: (next: KybHolderDraft) => void; otherSigners: KybOtherSigner[]; error: string | null; ref?: Ref<HTMLFieldSetElement> }) {
  const t = useTranslations('panel.settings.kyb.documents.holder');
  const tNewTab = useTranslations('portal.ideas.protection');
  const name = useId();
  const errorId = `${name}-error`;
  const policy = (chunks: ReactNode) => (
    <FirstLayerLink href={legalPathOf('privacidad')} newTab={tNewTab('newTab')}>
      {chunks}
    </FirstLayerLink>
  );
  const options: Array<{ key: string; holder: KybHolder; userId: string | null; label: string }> = [
    { key: 'self', holder: 'SELF', userId: null, label: t('self') },
    ...otherSigners.map((signer) => ({ key: signer.userId, holder: 'OTHER_SIGNER' as const, userId: signer.userId, label: t('otherSigner', { name: signer.name || t('noName'), role: signer.roleLabel ?? t('noRole') }) })),
    { key: 'third', holder: 'THIRD_PARTY', userId: null, label: t('thirdParty') }
  ];
  return (
    <fieldset ref={ref} className={`flex flex-col gap-1 rounded-xl ${error ? 'border-2 border-red-700 p-2' : ''}`} aria-describedby={error ? errorId : undefined} data-testid="kyb-holder">
      <legend className="text-sm font-bold text-varsity-navy">{t('legend')}</legend>
      <p className="text-sm text-ink-soft">{t('access')}</p>
      {options.map((option) => (
        <label key={option.key} className="flex min-h-11 cursor-pointer items-center gap-3">
          <input
            type="radio"
            name={name}
            checked={value.holder === option.holder && value.holderUserId === option.userId}
            onChange={() => onChange({ holder: option.holder, holderUserId: option.userId, thirdPartyInformed: false })}
            className="size-5 shrink-0 accent-varsity-emerald"
          />
          <span>{option.label}</span>
        </label>
      ))}
      {value.holder === 'OTHER_SIGNER' ? <p className="text-sm text-ink-soft">{t.rich('otherSignerNotice', { link: policy })}</p> : null}
      {value.holder === 'THIRD_PARTY' ? (
        <>
          <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
            <input type="checkbox" checked={value.thirdPartyInformed} onChange={(event) => onChange({ ...value, thirdPartyInformed: event.target.checked })} className="korum-check korum-check-start text-varsity-emerald" />
            <span>{t('thirdPartyInformed')}</span>
          </label>
          {/* El enlace va fuera de la etiqueta: pulsarlo no marca la casilla. Es lo que se puede enviar a esa persona. */}
          <p className="ps-8 text-sm">{t.rich('policyLink', { link: policy })}</p>
        </>
      ) : null}
      {error ? (
        <div id={errorId}>
          {/* Se anuncia (`role="alert"`) sin llevarse el foco: quien sube lo recibe en la opción o la casilla que falta. */}
          <FormAlert focusOnShow={false}>{error}</FormAlert>
        </div>
      ) : null}
    </fieldset>
  );
}
