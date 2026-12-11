'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { cancelEntityExitAction, requestEntityExitAction, type ExitActionResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/exit-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { operationalPhase } from '@/core/entity/standing-rules';
import { Link } from '@/i18n/navigation';
import { useApprovalsNotice } from './approvals-notice';
import { useFreshCode } from './use-fresh-code';

/**
 * Dejar KORUM (Sprint 5.10d, decisiones 55 y 98; condiciones para entidades §15.1 y §15.3). Cualquiera de las personas firmantes la pide, con su código de la app de
 * verificación y marcando que entiende lo que pasa; la otra persona firmante y el email general reciben un aviso. Quien la pidió o la otra persona la anulan
 * mientras no hayan empezado los 30 días de descarga. Un cierre anunciado por KORUM se ve aquí, pero no se anula desde el panel.
 *
 * **Con deuda o contracargos abiertos** (Sprint 5.20c3b, decisiones 197, 215 y 216): enseña lo que la entidad tiene pendiente con KORUM, con los enlaces para
 * pagarlo o pedir un acuerdo; para pedir la baja hay que marcar además la casilla que lo reconoce. La baja queda en «baja operativa» hasta quedar a 0 y, ya a 0,
 * sin nada en marcha, se descarga el certificado de saldo cero.
 */

export interface ExitSectionState {
  status: 'NONE' | 'NOTICE' | 'WINDING_DOWN' | 'DOWNLOAD_WINDOW';
  origin: 'ENTITY' | 'KORUM_CLOSURE' | null;
  cancellable: boolean;
  /** La entidad está suspendida entera: pedir la baja no la levanta y lo que está en marcha sigue parado (condiciones §15.2, decisión 104). */
  suspended?: boolean;
  /** Fecha ya escrita en el idioma de la página (hasta cuándo se descargan los datos). */
  downloadEndsLabel: string | null;
  /** «Baja operativa»: ya terminó lo que estaba en marcha y la baja espera a que la entidad quede a 0 (decisión 216). */
  operational?: boolean;
  /** Lo que la entidad tiene pendiente con KORUM, leído en el servidor (decisiones 197 y 216). */
  balance?: ExitBalanceState;
  /** Enlace al certificado de saldo cero: solo con una baja abierta y nada pendiente (decisión 217). */
  certificateHref?: string | null;
}

export interface ExitBalanceState {
  /** Lo que debe, ya escrito en el idioma de la página; `null` si no debe nada. */
  debtLabel: string | null;
  /** Lo mismo en céntimos: va con la casilla, para que el servidor compruebe que lo reconocido es lo que se enseñaba. */
  debtCents: number;
  openCases: number;
  /** Un pago a KORUM desde el panel (deuda, servicio o aportación) que aún se confirma, o lo que sobró de uno y falta devolver. */
  inFlight: boolean;
  /** Una venta devuelta o cancelada cuyo cargo por las devoluciones aún no ha nacido: no se dice «no debéis nada» hasta que nazca y se vea. */
  chargesPending: boolean;
  /** Con la baja abierta y a 0, aún queda algo en marcha o dinero por mover a nombre de la entidad: la baja espera a que termine (Sprint 5.20c3c, N89). */
  pendingMoney: boolean;
  /** La deuda más antigua (`DE-n`), para que «Pedir un acuerdo» llegue al buzón prioritario ya con ella citada; `null` sin deuda. */
  agreementReference: string | null;
  /** Debe algo o tiene contracargos abiertos: pedir la baja exige reconocerlo. */
  needsAcknowledgement: boolean;
}

const ERROR_KEYS = ['REAUTH_REQUIRED', 'FORBIDDEN', 'ALREADY_REQUESTED', 'TOO_LATE', 'NOT_CANCELLABLE', 'NOT_FOUND', 'DEBT_NOT_ACKNOWLEDGED', 'BALANCE_CHANGED', 'PAYOUT_PENDING'] as const;

export function EntityExitSection({ orgSlug, state, canAct, email }: { orgSlug: string; state: ExitSectionState; canAct: boolean; email: string }) {
  const t = useTranslations('panel.settings.exit');
  const router = useRouter();
  const notify = useApprovalsNotice();
  const { run, dialog } = useFreshCode<ExitActionResult>(email);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const introRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const refocusOpen = useRef(false);
  const mode = state.status === 'NONE' ? 'request' : 'cancel';
  const balance = state.balance;
  const needsAcknowledgement = mode === 'request' && balance?.needsAcknowledgement === true;
  useEffect(() => {
    if (open) introRef.current?.focus();
    else if (refocusOpen.current) {
      refocusOpen.current = false;
      openRef.current?.focus();
    }
  }, [open]);

  function close(returnFocus: boolean) {
    refocusOpen.current = returnFocus;
    setOpen(false);
    setConfirmed(false);
    setAcknowledged(false);
    setError(null);
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const action = mode === 'request' ? requestEntityExitAction : cancelEntityExitAction;
      // Con la casilla va lo que se enseñaba al marcarla: si cambió mientras tanto, el servidor no la pide y se vuelve a leer (`BALANCE_CHANGED`).
      const payload = needsAcknowledgement && balance ? { confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: balance.debtCents, acknowledgedOpenCases: balance.openCases } : { confirm: true };
      const result = await run(() => action(orgSlug, payload));
      if (result.status === 'OK') {
        notify(t(`done.${mode}`));
        close(false);
        router.refresh();
      } else {
        setError(t(`errors.${(ERROR_KEYS as readonly string[]).includes(result.reason) ? result.reason : 'generic'}`));
        // Lo pendiente cambió mientras tanto (nació una deuda, se pagó algo o cambió un contracargo): se vuelve a leer para enseñarlo con su casilla.
        if (result.reason === 'DEBT_NOT_ACKNOWLEDGED' || result.reason === 'BALANCE_CHANGED') {
          // Las casillas valían para lo que se enseñaba: con lo nuevo, se vuelven a marcar.
          setAcknowledged(false);
          setConfirmed(false);
          router.refresh();
        }
      }
    } catch {
      setError(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  const canChange = canAct && (mode === 'request' || state.cancellable);

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid="entity-exit" data-status={state.status}>
      <h3 id={`${id}-title`} className="font-corp text-lg font-extrabold text-varsity-navy">
        {t('title')}
      </h3>
      <p className="font-semibold text-ink" data-testid="entity-exit-current">
        {state.status === 'NONE'
          ? t('current.NONE')
          : t(`current.${state.origin === 'KORUM_CLOSURE' ? 'CLOSURE' : 'ENTITY'}.${state.operational === true ? operationalKey(state) : state.status}`, { date: state.downloadEndsLabel ?? '' })}
      </p>
      {state.status === 'NONE' ? <p className="text-sm text-ink-soft">{t('help')}</p> : null}
      {balance && (state.status !== 'NONE' || balance.needsAcknowledgement || balance.inFlight || balance.chargesPending) ? (
        <ExitBalanceBlock orgSlug={orgSlug} balance={balance} leaving={state.status !== 'NONE'} certificateHref={state.certificateHref ?? null} />
      ) : null}
      {canChange ? (
        open ? (
          <div className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3">
            <p ref={introRef} tabIndex={-1} className="text-sm font-semibold text-varsity-navy outline-none focus-visible:ring-2 focus-visible:ring-varsity-gold">
              {t(`${mode}.intro`)}
            </p>
            {mode === 'request' ? (
              <ul className="list-disc space-y-1 pl-5 text-sm text-ink" data-testid="entity-exit-effects">
                {state.suspended ? (
                  <li className="font-semibold" data-testid="entity-exit-suspended">
                    {t('request.effects.suspended')}
                  </li>
                ) : null}
                {(['noNew', 'running', 'download', 'closed', 'kept', 'cancel'] as const).map((effect) => (
                  <li key={effect}>{t(`request.effects.${effect}`)}</li>
                ))}
                {needsAcknowledgement ? (
                  <li className="font-semibold" data-testid="entity-exit-debt-effect">
                    {t('request.effects.debt')}
                  </li>
                ) : null}
              </ul>
            ) : null}
            {/* El aviso de error va antes de las casillas (N84, SESIÓN Q1): el foco llega a él y, con el teclado, lo siguiente son las casillas que hay que volver a marcar. */}
            {error ? <FormAlert>{error}</FormAlert> : null}
            {needsAcknowledgement ? (
              <label className="flex min-h-11 items-start gap-2 text-sm font-semibold">
                <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} className="korum-check korum-check-start" data-testid="entity-exit-acknowledge" />
                <span>{t('request.acknowledge')}</span>
              </label>
            ) : null}
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="korum-check korum-check-start" data-testid="entity-exit-confirm" />
              <span>{t(`${mode}.confirm`)}</span>
            </label>
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={!confirmed || (needsAcknowledgement && !acknowledged) || busy} aria-busy={busy} onClick={() => void submit()} className="tactile-btn disabled:opacity-60" data-testid="entity-exit-submit">
                {busy ? t('saving') : t(`${mode}.submit`)}
              </button>
              <button type="button" disabled={busy} onClick={() => close(true)} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy bg-white px-4 font-bold text-varsity-navy disabled:opacity-60">
                {t('back')}
              </button>
            </div>
          </div>
        ) : (
          <button ref={openRef} type="button" onClick={() => setOpen(true)} className="inline-flex min-h-11 w-fit items-center rounded-xl border-2 border-varsity-navy bg-white px-4 font-bold text-varsity-navy" data-testid="entity-exit-open">
            {t(`${mode}.open`)}
          </button>
        )
      ) : state.status !== 'NONE' && !state.cancellable ? (
        <p className="text-sm text-ink-soft">{t(state.origin === 'KORUM_CLOSURE' ? 'closureNotCancellable' : 'tooLate')}</p>
      ) : !canAct ? (
        <p className="text-sm text-ink-soft">{t('onlySigners')}</p>
      ) : null}
      {dialog}
    </section>
  );
}

const linkClass = 'inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4';

/**
 * En «baja operativa», qué la hace esperar (Sprint 5.20c3c, N89): lo que debe o sus contracargos; sin ellos, algo que aún se mueve (el bloque de abajo dice qué);
 * a 0, la suspensión de toda la entidad (una baja pedida por ella no abre los 30 días suspendida, decisión 104) o nada.
 */
function operationalKey(state: ExitSectionState): string {
  return operationalPhase({ needsAcknowledgement: state.balance?.needsAcknowledgement === true, clear: !!state.certificateHref, origin: state.origin, entitySuspended: state.suspended === true });
}

/** Lo que la entidad tiene pendiente con KORUM, con dónde pagarlo y cómo pedir un acuerdo; a 0 y con la baja abierta, el certificado de saldo cero. */
function ExitBalanceBlock({ orgSlug, balance, leaving, certificateHref }: { orgSlug: string; balance: ExitBalanceState; leaving: boolean; certificateHref: string | null }) {
  const t = useTranslations('panel.settings.exit.balance');
  const pending = balance.needsAcknowledgement;
  return (
    <div className={`flex flex-col gap-1 rounded-xl border-2 p-3 text-sm ${pending ? 'border-amber-300 bg-amber-50 text-amber-950' : 'border-varsity-navy/15 bg-varsity-ivory text-ink'}`} data-testid="entity-exit-balance" data-pending={pending ? 'true' : 'false'}>
      <h4 className="font-corp font-extrabold">{t('title')}</h4>
      {balance.debtLabel ? (
        <p className="font-corp font-bold tabular-nums" data-testid="entity-exit-balance-debt">
          {t('debt', { amount: balance.debtLabel })}
        </p>
      ) : null}
      {balance.openCases > 0 ? <p data-testid="entity-exit-balance-cases">{t('openCases', { count: balance.openCases })}</p> : null}
      {!pending && !balance.inFlight && !balance.chargesPending ? <p>{t('clear')}</p> : null}
      {balance.inFlight ? <p>{t(leaving ? 'inFlight' : 'inFlightBefore')}</p> : null}
      {balance.chargesPending ? <p data-testid="entity-exit-balance-charge">{t(leaving ? 'chargePending' : 'chargePendingBefore')}</p> : null}
      {balance.pendingMoney ? <p data-testid="entity-exit-balance-money">{t('pendingMoney')}</p> : null}
      {pending ? <p data-testid="entity-exit-balance-waits">{t(leaving ? 'waits' : 'waitsBefore')}</p> : null}
      {pending || leaving ? <p className="text-ink-soft">{t(pending || balance.inFlight || balance.chargesPending || balance.pendingMoney ? 'keep' : 'keepAfter')}</p> : null}
      {pending ? (
        <div className="flex flex-wrap gap-x-4">
          {balance.debtLabel ? (
            <Link href={{ pathname: `/panel/${orgSlug}/liquidaciones`, hash: 'deudas' }} className={linkClass} data-testid="entity-exit-balance-pay">
              {t('pay')}
            </Link>
          ) : null}
          <Link
            href={{ pathname: `/panel/${orgSlug}/soporte`, ...(balance.agreementReference ? { query: { acuerdo: balance.agreementReference } } : {}), hash: 'support-korum' }}
            className={linkClass}
            data-testid="entity-exit-balance-agreement"
          >
            {t('agreement')}
          </Link>
        </div>
      ) : null}
      {certificateHref ? (
        <a href={certificateHref} className={linkClass} data-testid="entity-exit-certificate">
          {t('certificate')}
        </a>
      ) : null}
    </div>
  );
}
