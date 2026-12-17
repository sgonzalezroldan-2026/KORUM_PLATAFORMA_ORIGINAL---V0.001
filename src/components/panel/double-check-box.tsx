'use client';

import clsx from 'clsx';
import { useFormatter, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition, type FormEvent } from 'react';
import { requestIdeaSignatureAction, signIdeaInPanelAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/aprobaciones/actions';
import { CodeField, FormAlert, SubmitButton } from '@/components/auth/auth-ui';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ModerationIdeaView } from '@/services/panel/approvals-data';
import { useApprovalsNotice } from './approvals-notice';

/** Motivos que se dicen junto al campo del código (Sprint 5.25f): el resto, en el aviso de la caja. */
const CODE_ERRORS = ['INVALID_CODE', 'CODE_REUSED', 'RATE_LIMITED', 'SECOND_FACTOR_LOCKED'] as const;
type CodeError = (typeof CODE_ERRORS)[number];
const isCodeError = (reason: string): reason is CodeError => (CODE_ERRORS as readonly string[]).includes(reason);

/**
 * Doble firma de una idea con quórum (`1/2 → 2/2`, QA-S02): las dos casillas (dirección y segunda firma) con quién firmó y cuándo. Quien firma lo hace aquí,
 * con el código de su aplicación de verificación (Sprint 5.25f, R-14); el enlace de un solo uso y el código por email siguen como alternativa (`/firmar`).
 * Liberar dinero no se firma desde aquí. El estado se dice con texto, no solo con el color.
 */
export function DoubleCheckBox({
  orgSlug,
  ideaId,
  doubleCheck,
  isSigner
}: {
  orgSlug: string;
  ideaId: number;
  doubleCheck: NonNullable<ModerationIdeaView['doubleCheck']>;
  isSigner: boolean;
}) {
  const t = useTranslations('panel.approvals.doubleCheck');
  const tErrors = useTranslations('panel.approvals.errors');
  const format = useFormatter();
  const router = useRouter();
  const announce = useApprovalsNotice();
  const [sentUntil, setSentUntil] = useState<string | null>(doubleCheck.myChallengeExpiresAt);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signing, startSigning] = useTransition();
  const [requesting, startRequesting] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  // Tras un código rechazado, el foco vuelve al campo (vacío) en cuanto se puede escribir en él, para teclear el siguiente sin buscarlo.
  useEffect(() => {
    if (codeError && !signing) formRef.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
  }, [codeError, signing]);
  const date = (iso: string) => format.dateTime(new Date(iso), MADRID_DATE_TIME);

  function sign(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setCodeError(null);
    startSigning(async () => {
      try {
        const result = await signIdeaInPanelAction(orgSlug, { ideaId, code, seen: doubleCheck.seen });
        if (result.status === 'OK') {
          setCode('');
          announce(t(result.signed?.complete ? 'panel.complete' : result.signed?.otherSignerNotified ? 'panel.waitingNotified' : 'panel.waiting'));
          router.refresh();
        } else if (isCodeError(result.reason)) {
          setCode('');
          setCodeError(t(`panel.errors.${result.reason}`));
        } else if (result.reason === 'TARGET_CHANGED') setError(t('panel.errors.TARGET_CHANGED'));
        else setError(tErrors(result.reason));
      } catch {
        setError(tErrors('failed'));
      }
    });
  }

  function request() {
    setError(null);
    startRequesting(async () => {
      try {
        const result = await requestIdeaSignatureAction(orgSlug, { ideaId });
        if (result.status === 'OK' && result.expiresAt) setSentUntil(result.expiresAt);
        else if (result.status === 'ERROR') setError(tErrors(result.reason));
      } catch {
        setError(tErrors('failed'));
      }
    });
  }

  return (
    <section aria-label={t('label')} className="korum-trust-vault flex flex-col gap-3 rounded-xl border-2 border-varsity-navy bg-white p-4" data-testid="double-check-box">
      <p className="font-corp text-lg font-extrabold tabular-nums text-varsity-navy">{t('progress', { signed: doubleCheck.signed, total: doubleCheck.slots.length })}</p>
      {doubleCheck.revalidatedVotes > 0 ? <p className="text-sm font-semibold text-amber-950">{`⚠️ ${t('revalidated', { count: doubleCheck.revalidatedVotes })}`}</p> : null}
      <ul className="mobile-stack grid gap-2 sm:grid-cols-2">
        {doubleCheck.slots.map((slot) => (
          <li
            key={slot.role}
            className={clsx('flex flex-col gap-0.5 rounded-lg border-2 p-3', slot.signedBy ? 'border-varsity-emerald bg-emerald-50' : 'border-dashed border-stone-300 bg-stone-50')}
          >
            <span className="text-sm font-extrabold text-varsity-navy">{slot.holderLabel ?? t(`roles.${slot.role}`)}</span>
            {slot.signedBy ? (
              <span className="text-sm text-emerald-950">
                {`✅ ${t('signedBy', { name: slot.signedBy.name || (slot.signedBy.roleLabel ?? ''), date: date(slot.signedBy.signedAt) })}`}
              </span>
            ) : (
              <span className="text-sm text-ink-soft">{`⏳ ${t('pending')}`}</span>
            )}
          </li>
        ))}
      </ul>
      {doubleCheck.mySlotOpen ? (
        <>
          <form ref={formRef} onSubmit={sign} className="flex flex-col gap-3" aria-describedby={`double-check-intro-${ideaId}`}>
            <p id={`double-check-intro-${ideaId}`} className="text-sm text-ink-soft">
              {t('panel.intro')}
            </p>
            <div className="max-w-xs">
              <CodeField
                label={t('panel.codeLabel')}
                value={code}
                error={codeError}
                disabled={signing}
                onChange={(event) => {
                  setCode(event.target.value.replace(/\D/g, '').slice(0, 6));
                  // Al teclear el código siguiente, el error del anterior deja de aplicarse.
                  setCodeError(null);
                }}
              />
            </div>
            <SubmitButton busy={signing} disabled={requesting || code.length !== 6} className="tactile-btn self-start disabled:opacity-60">
              {`✍️ ${t('panel.submit')}`}
            </SubmitButton>
          </form>
          <div className="flex flex-col gap-2 border-t border-stone-200 pt-3">
            <p className="text-sm text-ink-soft">{t('panel.emailAlternative')}</p>
            {sentUntil ? <FormAlert tone="success">{t('sent', { date: date(sentUntil) })}</FormAlert> : null}
            <button
              type="button"
              onClick={request}
              disabled={requesting || signing}
              aria-busy={requesting || undefined}
              className="min-h-11 self-start font-semibold text-varsity-navy underline underline-offset-4 disabled:opacity-60"
            >
              {requesting ? t('requesting') : t(sentUntil ? 'resend' : 'request')}
            </button>
          </div>
        </>
      ) : (
        <p className="text-sm text-ink-soft">{t(isSigner ? 'notYours' : 'readOnly')}</p>
      )}
      {error ? <FormAlert>{error}</FormAlert> : null}
    </section>
  );
}
