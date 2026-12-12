import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import type { VerifactuEnvironment } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';

/**
 * Alertas de la cola de envío a la AEAT (Sprint 5.23). Sin datos personales: el número de la factura, el código de la AEAT y su descripción ya sin NIF ni
 * razón social (`sanitizeAeatText`).
 */

export const failingAlertKey = (environment: VerifactuEnvironment) => `VERIFACTU_SUBMISSION_FAILING:${environment}`;

export interface FailingDetail {
  /** `CONFIGURATION`: falta el certificado; `OUTAGE`: la AEAT no atiende; `ENVELOPE`: rechaza el envío entero (cabecera, certificado o formato). */
  reason: 'CONFIGURATION' | 'OUTAGE' | 'ENVELOPE';
  failures: number;
  pending: number;
  errorCode: string | null;
  errorText: string | null;
  missing?: string[];
  nextAttemptAt: string | null;
}

export async function raiseFailing(db: Db, environment: VerifactuEnvironment, detail: FailingDetail, now: Date): Promise<void> {
  await raiseAlert(db, { type: 'VERIFACTU_SUBMISSION_FAILING', severity: 'CRITICAL', dedupeKey: failingAlertKey(environment), detail: { environment, ...detail, missing: detail.missing ?? [] } }, now);
}

/** El primer envío que la AEAT atiende cierra el aviso de caída (y el de configuración). */
export async function resolveFailing(db: Db, environment: VerifactuEnvironment): Promise<void> {
  await resolveAlert(db, failingAlertKey(environment));
}

export interface RecordIssue {
  invoiceId: number;
  organizationId: string;
  invoiceNumber: string;
  status: 'REJECTED' | 'ACCEPTED_WITH_ERRORS';
  errorCode: string | null;
  errorText: string | null;
}

/** Un registro rechazado abre una alerta crítica; uno aceptado con errores, un aviso. Cada uno con su factura, para ir a ella desde la consola. */
export async function raiseRecordIssue(db: Db, issue: RecordIssue, now: Date): Promise<void> {
  const rejected = issue.status === 'REJECTED';
  await raiseAlert(
    db,
    {
      type: rejected ? 'VERIFACTU_RECORD_REJECTED' : 'VERIFACTU_RECORD_WITH_ERRORS',
      severity: rejected ? 'CRITICAL' : 'WARNING',
      dedupeKey: `${rejected ? 'VERIFACTU_RECORD_REJECTED' : 'VERIFACTU_RECORD_WITH_ERRORS'}:${issue.invoiceId}`,
      organizationId: issue.organizationId,
      targetType: 'Invoice',
      targetId: String(issue.invoiceId),
      detail: { invoiceNumber: issue.invoiceNumber, errorCode: issue.errorCode, errorText: issue.errorText }
    },
    now
  );
}
