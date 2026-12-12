import { getFormatter, getTranslations } from 'next-intl/server';
import type { VerifactuAlertDetail } from '@/core/admin/console-alert-details';
import { fieldI18nKey } from '@/core/admin/settings-model';
import { ALTA_PROBLEMS, LOCAL_REJECTION_CODE } from '@/core/tax/verifactu/registro';
import { Link } from '@/i18n/navigation';
import { ResolveAlertButton } from './alert-actions';

const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;
const PROBLEMS = new Set<string>(ALTA_PROBLEMS);
const HTTP_CODE = /^HTTP_(\d{3})$/;

/**
 * Qué pasa con el envío de facturas a la AEAT (Sprint 5.23), bajo el título de su alerta: el envío que falla (falta el certificado, la AEAT no atiende o rechaza el
 * envío entero) o el registro de una factura que la AEAT no acepta o acepta con errores. Los textos de la AEAT llegan sin NIF ni razón social.
 */
/** Una factura que KORUM apartó sin enviarla, por sus datos: su alerta no dice que la AEAT la rechazó, porque no le llegó. */
export const isLocalRejection = (detail: VerifactuAlertDetail): boolean => detail.kind === 'RECORD' && detail.rejected && detail.errorCode === LOCAL_REJECTION_CODE;

export async function VerifactuAlertText({ detail, locale }: { detail: VerifactuAlertDetail; locale: string }) {
  const t = await getTranslations({ locale, namespace: 'admin' });
  const format = await getFormatter({ locale });
  const http = detail.errorCode ? HTTP_CODE.exec(detail.errorCode) : null;
  // El código de la AEAT con su descripción; una respuesta HTTP sin mensaje de la AEAT, por su código; un fallo de la conexión, con su detalle técnico.
  const aeat = http
    ? t('alerts.verifactu.http', { status: http[1] ?? '' })
    : detail.errorCode
      ? detail.errorText
        ? t('alerts.verifactu.code', { code: detail.errorCode, text: detail.errorText })
        : t('alerts.verifactu.codeOnly', { code: detail.errorCode })
      : detail.errorText
        ? t('alerts.verifactu.technical', { text: detail.errorText })
        : null;

  if (detail.kind === 'RECORD') {
    const number = detail.invoiceNumber ?? '—';
    return (
      <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="verifactu-record-detail">
        {(isLocalRejection(detail)
          ? [t('alerts.verifactu.local', { number, text: localProblems(detail.errorText).map((code) => t(`alerts.verifactu.problems.${code}`)).join('; ') || '—' })]
          : [t(detail.rejected ? 'alerts.verifactu.recordRejected' : 'alerts.verifactu.recordWithErrors', { number }), aeat]
        )
          .filter((part): part is string => part !== null)
          .join(' ')}
      </span>
    );
  }
  const missing = detail.missing.map((key) => (key === 'ENCRYPTION_PREVIOUS_KEYS' ? t('alerts.verifactu.previousKeys') : t(`settings.secrets.${fieldI18nKey(key)}.label`))).join(', ');
  return (
    <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="verifactu-failing-detail">
      {[
        t(`alerts.verifactu.environment.${detail.environment}`),
        detail.reason === 'CONFIGURATION'
          ? t('alerts.verifactu.failing.CONFIGURATION', { pending: detail.pending ?? 0, missing: missing || '—' })
          : detail.reason === 'ENVELOPE'
            ? t('alerts.verifactu.failing.ENVELOPE', { pending: detail.pending ?? 0 })
            : t('alerts.verifactu.failing.OUTAGE', { failures: detail.failures ?? 0, pending: detail.pending ?? 0 }),
        aeat,
        detail.nextAttemptAt ? t('alerts.verifactu.nextAttempt', { date: format.dateTime(new Date(detail.nextAttemptAt), TIME) }) : null
      ]
        .filter((part): part is string => part !== null)
        .join(' ')}
    </span>
  );
}

/** Los motivos por los que KORUM apartó una factura: los códigos que guarda (`ALTA_PROBLEMS`), sin nada que no sea uno de ellos. */
const localProblems = (text: string | null): string[] => (text ?? '').split(',').filter((code) => PROBLEMS.has(code));

/** Lo que se puede hacer: ir a los Ajustes si falta el certificado y cerrar la alerta (la del envío vuelve a abrirse si el fallo sigue). */
export async function VerifactuAlertActions({ alertId, detail, locale }: { alertId: string; detail: VerifactuAlertDetail; locale: string }) {
  const t = await getTranslations({ locale, namespace: 'admin' });
  const explain =
    detail.kind === 'FAILING'
      ? t('alerts.verifactu.failingExplain')
      : isLocalRejection(detail)
        ? t('alerts.verifactu.localExplain')
        : t(detail.rejected ? 'alerts.verifactu.rejectedExplain' : 'alerts.verifactu.withErrorsExplain');
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-ink-soft">{explain}</p>
      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
        {detail.kind === 'FAILING' && detail.reason !== 'OUTAGE' ? (
          <Link href="/admin/ajustes#facturacion" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-verifactu-settings-link">
            {t('alerts.verifactu.openSettings')}
          </Link>
        ) : null}
        <ResolveAlertButton alertId={alertId} describedBy={`alert-title-${alertId}`} />
      </div>
    </div>
  );
}
