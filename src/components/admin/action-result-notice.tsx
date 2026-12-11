'use client';

import type { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useRouter } from '@/i18n/navigation';
import { ReauthLink } from './reauth-link';

/** Lo que devuelven las acciones de la consola con explicación y segundo factor: hecho, sin el segundo factor, datos no válidos o rechazada con su motivo. */
export type ConsoleActionResult = { status: 'DONE' } | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' } | { status: 'REJECTED'; reason: string };

/**
 * Lo que se dice al fallar una acción de la consola: el fallo, o el motivo con el enlace para volver a pasar el segundo factor y, si otra persona ya lo hizo o
 * algo cambió (`reloadWhen`), el botón de recargar. Los textos salen del espacio de nombres de cada formulario (`result.*`, `reauthLink` y `reload`).
 */
export function ActionResultNotice({
  t,
  result,
  failed,
  testId,
  reauthNext,
  reloadWhen,
  extra
}: {
  t: ReturnType<typeof useTranslations>;
  result: ConsoleActionResult | null;
  failed: boolean;
  testId: string;
  /** La ruta de la consola a la que se vuelve tras el segundo factor. */
  reauthNext: string;
  /** Si el motivo del rechazo se arregla recargando; sin él, no hay botón. */
  reloadWhen?: (reason: string) => boolean;
  /** Lo que se añade al final, como el enlace a la ficha de la entidad. */
  extra?: ReactNode;
}): ReactNode {
  const router = useRouter();
  if (failed) {
    return (
      <p role="alert" className="text-sm font-semibold text-red-900">
        {t('result.FAILED')}
      </p>
    );
  }
  if (!result || result.status === 'DONE') return null;
  const reload = result.status === 'REJECTED' && reloadWhen !== undefined && reloadWhen(result.reason);
  return (
    <p role="alert" className="text-sm font-semibold text-red-900" data-testid={testId}>
      {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
      {result.status === 'REAUTH_REQUIRED' ? (
        <>
          {' '}
          <ReauthLink next={reauthNext}>{t('reauthLink')}</ReauthLink>
        </>
      ) : null}
      {reload ? (
        <>
          {' '}
          <button type="button" onClick={() => router.refresh()} className="inline-flex min-h-11 items-center font-bold underline">
            {t('reload')}
          </button>
        </>
      ) : null}
      {extra}
    </p>
  );
}
