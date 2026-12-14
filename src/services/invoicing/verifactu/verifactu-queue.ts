import { FAILING_ALERT_AFTER, failureStreak, isServed, nextSubmissionAt, type SubmissionOutcome } from '@/core/tax/verifactu/flow-control';
import { remisionEnvelope } from '@/core/tax/verifactu/registro';
import { outcomeOfLine, parseRemisionResponse, sanitizeAeatText, type RecordOutcome } from '@/core/tax/verifactu/respuesta';
import { inTransaction, type Db } from '@/lib/db';
import { raiseFailing, raiseRecordIssue, resolveFailing } from './verifactu-alerts';
import { LOCAL_REJECTION_CODE } from '@/core/tax/verifactu/registro';
import { buildNextBatch, type BatchInvoice } from './verifactu-batch';
import { settleUnknownRecords } from './verifactu-consult';
import type { VerifactuSender } from './verifactu-config';
import type { TransportResult } from './verifactu-transport';

/**
 * Cola de envío de facturas a la AEAT (Sprint 5.23, decisión 247). Cada llamada: primero consulta lo que quedó sin saber si llegó (`verifactu-consult.ts`);
 * después envía lotes de hasta 1.000 registros, cada uno cuando el control de flujo lo permite (`flow-control.ts`). La reserva (`PENDING` → `SENT`, con su
 * envío) se hace con un bloqueo propio, así que dos llamadas a la vez (la emisión de dos facturas, la tarea programada) nunca envían lo mismo; la llamada a la
 * AEAT va fuera de toda transacción. La emisión no espera a nada de esto: la factura ya está en la cadena, cuadrada con el libro mayor.
 */

const QUEUE_LOCK = 'korum:verifactu-queue';
const RECENT_SUBMISSIONS = 12;
/** Las dos transacciones de un envío tocan hasta 1.000 facturas (y sus alertas): más tiempo que el de una transacción normal. */
const QUEUE_TRANSACTION = { maxWait: 10_000, timeout: 120_000 } as const;
/** Lo que falta cuando el NIF de un destinatario se cifró con una clave que el servidor ya no tiene (una rotación sin la anterior). */
export const MISSING_PREVIOUS_KEYS = 'ENCRYPTION_PREVIOUS_KEYS';

export interface FlushOptions {
  now?: () => Date;
  /** Instante (ms) pasado el cual no se empieza otro envío. */
  deadline?: number;
  /** Envíos como mucho en esta llamada. */
  maxBatches?: number;
}

export interface FlushReport {
  batches: number;
  registered: number;
  rejected: number;
  consulted: number;
  /** Cuándo podrá salir el siguiente envío, si hay algo esperando. */
  nextAttemptAt: Date | null;
  /** `CONFIGURATION`: falta el certificado; `BUSY`: otro proceso está enviando. */
  blocked: 'CONFIGURATION' | 'BUSY' | null;
}

type Reservation =
  | { kind: 'RESERVED'; submissionId: number; xml: string; invoices: BatchInvoice[]; pending: number; locallyRejected: number }
  | { kind: 'EMPTY' }
  | { kind: 'BUSY' }
  | { kind: 'WAIT'; nextAttemptAt: Date }
  | { kind: 'CONFIGURATION'; pending: number; missing: string[] }
  | { kind: 'ONLY_LOCAL_REJECTIONS'; rejected: number };

/** Los últimos envíos del entorno, de los que salen el ritmo y la racha de fallos (control de flujo de la AEAT). */
function recentSubmissions(tx: Db, environment: VerifactuSender['environment']) {
  return tx.verifactuSubmission.findMany({ where: { environment }, orderBy: { id: 'desc' }, take: RECENT_SUBMISSIONS, select: { sentAt: true, respondedAt: true, outcome: true, waitSeconds: true } });
}

async function reserveBatch(db: Db, sender: VerifactuSender, now: Date): Promise<Reservation> {
  return inTransaction(db, async (tx) => {
    const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${QUEUE_LOCK})) AS locked`;
    if (!lock?.locked) return { kind: 'BUSY' };
    const environment = sender.environment;
    const pending = await tx.invoice.count({ where: { verifactuStatus: 'PENDING', verifactuEnvironment: environment } });
    if (pending === 0) return { kind: 'EMPTY' };
    if (sender.missing.length > 0) return { kind: 'CONFIGURATION', pending, missing: sender.missing };
    const recent = await recentSubmissions(tx, environment);
    const at = nextSubmissionAt(recent, pending, now);
    if (at) return recent[0]?.respondedAt === null ? { kind: 'BUSY' } : { kind: 'WAIT', nextAttemptAt: at };

    const batch = await buildNextBatch(tx, environment, sender.keyring);
    if (!batch) return { kind: 'EMPTY' };
    if ('keyUnavailable' in batch) return { kind: 'CONFIGURATION', pending, missing: [MISSING_PREVIOUS_KEYS] };
    for (const invoice of batch.rejected) {
      // Los códigos del problema (`ALTA_PROBLEMS`): la consola los traduce.
      const errorText = invoice.problems.join(',').slice(0, 500);
      await tx.invoice.update({ where: { id: invoice.id }, data: { verifactuStatus: 'REJECTED', verifactuErrorCode: LOCAL_REJECTION_CODE, verifactuErrorText: errorText } });
      await raiseRecordIssue(tx, { invoiceId: invoice.id, organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, status: 'REJECTED', errorCode: LOCAL_REJECTION_CODE, errorText }, now);
      await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: invoice.organizationId, action: 'invoice.rejected', targetType: 'Invoice', targetId: String(invoice.id), metadataJson: { invoiceNumber: invoice.invoiceNumber, code: LOCAL_REJECTION_CODE } } });
    }
    if (batch.included.length === 0) return { kind: 'ONLY_LOCAL_REJECTIONS', rejected: batch.rejected.length };
    const submission = await tx.verifactuSubmission.create({ data: { environment, recordCount: batch.included.length, sentAt: now }, select: { id: true } });
    await tx.invoice.updateMany({ where: { id: { in: batch.included.map((invoice) => invoice.id) }, verifactuStatus: 'PENDING' }, data: { verifactuStatus: 'SENT', sentAt: now, verifactuSubmissionId: submission.id } });
    return { kind: 'RESERVED', submissionId: submission.id, xml: remisionEnvelope(batch.issuer, batch.records), invoices: batch.included, pending: pending - batch.included.length - batch.rejected.length, locallyRejected: batch.rejected.length };
  }, QUEUE_TRANSACTION);
}

interface Interpreted {
  outcome: SubmissionOutcome;
  csv: string | null;
  waitSeconds: number | null;
  errorCode: string | null;
  errorText: string | null;
  /** Estado de cada factura por su número; las que falten (sin su línea, o ya presentadas: 3000) se quedan en `SENT` y se consultan después. */
  byNumber: Map<string, RecordOutcome>;
}

function interpret(result: TransportResult): Interpreted {
  const empty = { csv: null, waitSeconds: null, byNumber: new Map<string, RecordOutcome>() };
  if (!result.delivered) return { ...empty, outcome: result.reachedServer ? 'UNKNOWN' : 'UNAVAILABLE', errorCode: null, errorText: result.reason.slice(0, 500) };
  const parsed = parseRemisionResponse(result.body);
  if (parsed.kind === 'FAULT') return { ...empty, outcome: parsed.fault.kind === 'CLIENT' ? 'REJECTED_ENVELOPE' : 'UNAVAILABLE', errorCode: parsed.fault.code, errorText: sanitizeAeatText(parsed.fault.text) };
  if (parsed.kind === 'UNREADABLE') return { ...empty, outcome: unreadableOutcome(result.status), errorCode: `HTTP_${result.status}`, errorText: parsed.reason.slice(0, 500) };
  const byNumber = new Map<string, RecordOutcome>();
  for (const line of parsed.lines) {
    const outcome = outcomeOfLine(line);
    if (outcome) byNumber.set(line.invoiceNumber, outcome);
  }
  const outcome: SubmissionOutcome = parsed.sendState === 'Correcto' ? 'CORRECT' : parsed.sendState === 'ParcialmenteCorrecto' ? 'PARTIALLY_CORRECT' : 'INCORRECT';
  return { outcome, csv: parsed.csv, waitSeconds: parsed.waitSeconds, errorCode: null, errorText: null, byNumber };
}

/**
 * Una respuesta sin SOAP. Con un 2xx el servicio la atendió y no se sabe qué registró (la AEAT pide reenviar; antes se consulta). Con cualquier otro código no
 * llegó al servicio: un 4xx (un cortafuegos, una dirección equivocada, el certificado rechazado) no se arregla solo y avisa al momento, salvo el de esperar
 * (408, 429); un 3xx o un 5xx se reintentan.
 */
function unreadableOutcome(status: number): SubmissionOutcome {
  if (status >= 200 && status < 300) return 'UNKNOWN';
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return 'REJECTED_ENVELOPE';
  return 'UNAVAILABLE';
}

async function recordResult(db: Db, sender: VerifactuSender, reservation: Extract<Reservation, { kind: 'RESERVED' }>, result: TransportResult, now: Date) {
  const interpreted = interpret(result);
  const counts = { registered: 0, rejected: 0 };
  await inTransaction(db, async (tx) => {
    await tx.verifactuSubmission.update({
      where: { id: reservation.submissionId },
      data: { respondedAt: now, outcome: interpreted.outcome, csv: interpreted.csv, waitSeconds: interpreted.waitSeconds, errorCode: interpreted.errorCode, errorText: interpreted.errorText }
    });
    const reserved = { verifactuSubmissionId: reservation.submissionId, verifactuStatus: 'SENT' as const };
    if (interpreted.outcome === 'UNAVAILABLE' || interpreted.outcome === 'REJECTED_ENVELOPE') {
      // No se registró nada: vuelven a la cola tal cual.
      await tx.invoice.updateMany({ where: reserved, data: { verifactuStatus: 'PENDING', sentAt: null } });
    } else {
      // Solo las que siguen reservadas para este envío; las que comparten estado y error se escriben juntas (pueden ser mil en un envío).
      const stillReserved = new Set((await tx.invoice.findMany({ where: { id: { in: reservation.invoices.map((invoice) => invoice.id) }, ...reserved }, select: { id: true } })).map((row) => row.id));
      const groups = new Map<string, { outcome: RecordOutcome; errorText: string | null; invoices: BatchInvoice[] }>();
      for (const invoice of reservation.invoices) {
        const outcome = interpreted.byNumber.get(invoice.invoiceNumber);
        if (!outcome || !stillReserved.has(invoice.id)) continue;
        const errorText = sanitizeAeatText(outcome.errorText);
        const key = JSON.stringify([outcome.status, outcome.errorCode, errorText]);
        const group = groups.get(key) ?? { outcome, errorText, invoices: [] };
        group.invoices.push(invoice);
        groups.set(key, group);
      }
      for (const { outcome, errorText, invoices } of groups.values()) {
        await tx.invoice.updateMany({ where: { id: { in: invoices.map((invoice) => invoice.id) }, ...reserved }, data: { verifactuStatus: outcome.status, providerReference: interpreted.csv, verifactuErrorCode: outcome.errorCode, verifactuErrorText: errorText } });
        if (outcome.status === 'REJECTED') counts.rejected += invoices.length;
        else counts.registered += invoices.length;
        if (outcome.status === 'ACCEPTED') continue;
        for (const invoice of invoices) await raiseRecordIssue(tx, { invoiceId: invoice.id, organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, status: outcome.status, errorCode: outcome.errorCode, errorText }, now);
        // Cada factura con un problema deja su fila (las aceptadas, solo la del envío).
        await tx.auditLog.createMany({
          data: invoices.map((invoice) => ({ actorType: 'SYSTEM' as const, organizationId: invoice.organizationId, action: outcome.status === 'REJECTED' ? 'invoice.rejected' : 'invoice.registration_issue', targetType: 'Invoice', targetId: String(invoice.id), metadataJson: { invoiceNumber: invoice.invoiceNumber, code: outcome.errorCode } }))
        });
      }
    }
    await tx.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        action: 'verifactu.submission',
        targetType: 'VerifactuSubmission',
        targetId: String(reservation.submissionId),
        metadataJson: { environment: sender.environment, outcome: interpreted.outcome, records: reservation.invoices.length, registered: counts.registered, rejected: counts.rejected, csv: interpreted.csv, errorCode: interpreted.errorCode }
      }
    });
    if (isServed(interpreted.outcome)) await resolveFailing(tx, sender.environment);
    else {
      const recent = await recentSubmissions(tx, sender.environment);
      const failures = failureStreak(recent);
      if (interpreted.outcome === 'REJECTED_ENVELOPE' || failures >= FAILING_ALERT_AFTER) {
        const nextAttemptAt = nextSubmissionAt(recent, reservation.pending + reservation.invoices.length, now);
        await raiseFailing(
          tx,
          sender.environment,
          { reason: interpreted.outcome === 'REJECTED_ENVELOPE' ? 'ENVELOPE' : 'OUTAGE', failures, pending: reservation.pending + reservation.invoices.length, errorCode: interpreted.errorCode, errorText: interpreted.errorText, nextAttemptAt: nextAttemptAt?.toISOString() ?? null },
          now
        );
      }
    }
  }, QUEUE_TRANSACTION);
  return counts;
}

/** Envía lo que la cola permita ahora. La llaman la emisión de cada factura (después de responder) y la tarea `INVOICE_SUBMIT`. */
export async function flushVerifactuQueue(db: Db, sender: VerifactuSender, options: FlushOptions = {}): Promise<FlushReport> {
  const clock = options.now ?? (() => new Date());
  const report: FlushReport = { batches: 0, registered: 0, rejected: 0, consulted: 0, nextAttemptAt: null, blocked: null };
  report.consulted = await settleUnknownRecords(db, sender, clock(), options.deadline);
  const maxBatches = options.maxBatches ?? 5;
  while (report.batches < maxBatches) {
    if (options.deadline !== undefined && Date.now() > options.deadline) break;
    const now = clock();
    const reservation = await reserveBatch(db, sender, now);
    if (reservation.kind === 'ONLY_LOCAL_REJECTIONS') {
      report.rejected += reservation.rejected;
      continue;
    }
    if (reservation.kind === 'EMPTY') break;
    if (reservation.kind === 'BUSY') {
      report.blocked = 'BUSY';
      break;
    }
    if (reservation.kind === 'WAIT') {
      report.nextAttemptAt = reservation.nextAttemptAt;
      break;
    }
    if (reservation.kind === 'CONFIGURATION') {
      report.blocked = 'CONFIGURATION';
      await raiseFailing(db, sender.environment, { reason: 'CONFIGURATION', failures: 0, pending: reservation.pending, errorCode: null, errorText: null, missing: reservation.missing, nextAttemptAt: null }, now);
      break;
    }
    const result = await sender.transport.send('REGISTER', reservation.xml);
    const counts = await recordResult(db, sender, reservation, result, clock());
    report.batches += 1;
    report.registered += counts.registered;
    report.rejected += counts.rejected + reservation.locallyRejected;
  }
  return report;
}
