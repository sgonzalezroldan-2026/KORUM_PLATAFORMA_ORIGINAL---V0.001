import { IN_FLIGHT_MS } from '@/core/tax/verifactu/flow-control';
import { issueDateOf } from '@/core/tax/verifactu/huella';
import { consultaEnvelope } from '@/core/tax/verifactu/registro';
import { parseConsultaResponse, sanitizeAeatText } from '@/core/tax/verifactu/respuesta';
import type { Db } from '@/lib/db';
import { raiseRecordIssue } from './verifactu-alerts';
import type { VerifactuSender } from './verifactu-config';

/**
 * Antes de volver a enviar una factura cuyo envío no se sabe si llegó (se cortó, la respuesta se perdió o no se pudo leer), se pregunta a la AEAT
 * (`ConsultaFactuSistemaFacturacion`, por su ejercicio, su mes y su número): si la tiene, queda con el estado que la AEAT le dio; si no, vuelve a la cola. Así
 * un envío de resultado desconocido nunca se duplica (QA-FIS15). Si la consulta tampoco contesta, la factura espera en `SENT`: a la hora la consola lo avisa
 * (`INVOICE_STUCK`) y el Super-Admin puede resolverla a mano. Las consultas van por turno (`verifactuCheckedAt`): una factura que la AEAT tiene con otra huella
 * o anulada se queda para una persona, pero no tapa a las demás. Pasado el plazo de quien llama, no se empieza otra consulta.
 */

const CONSULTS_PER_RUN = 50;

export async function settleUnknownRecords(db: Db, sender: VerifactuSender, now: Date, deadline?: number): Promise<number> {
  const cutoff = new Date(now.getTime() - IN_FLIGHT_MS);
  // Un envío que lleva demasiado sin respuesta se cortó en mitad (el proceso terminó): su resultado es desconocido.
  await db.verifactuSubmission.updateMany({ where: { environment: sender.environment, respondedAt: null, sentAt: { lt: cutoff } }, data: { respondedAt: now, outcome: 'UNKNOWN', errorText: 'no-response' } });
  if (sender.missing.length > 0) return 0;
  const unknown = await db.invoice.findMany({
    where: {
      verifactuStatus: 'SENT',
      verifactuEnvironment: sender.environment,
      OR: [{ verifactuSubmission: { respondedAt: { not: null } } }, { verifactuSubmissionId: null, sentAt: { lt: cutoff } }]
    },
    orderBy: [{ verifactuCheckedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
    take: CONSULTS_PER_RUN,
    select: { id: true, organizationId: true, invoiceNumber: true, issuerTaxId: true, issuerName: true, issuedAt: true, verifactuHash: true, verifactuSubmissionId: true }
  });
  let consulted = 0;
  for (const invoice of unknown) {
    if (deadline !== undefined && Date.now() > deadline) break;
    // Su turno pasa al final de la fila aunque la AEAT no conteste: la siguiente vez se empieza por otra.
    await db.invoice.updateMany({ where: { id: invoice.id, verifactuStatus: 'SENT' }, data: { verifactuCheckedAt: now } });
    const issuer = { name: invoice.issuerName ?? '', taxId: invoice.issuerTaxId ?? '' };
    const result = await sender.transport.send('QUERY', consultaEnvelope(issuer, { invoiceNumber: invoice.invoiceNumber, issueDate: issueDateOf(invoice.issuedAt) }));
    // Si la AEAT no contesta a la consulta, tampoco contestará a las demás ahora: se deja para la siguiente vez.
    if (!result.delivered) break;
    const parsed = parseConsultaResponse(result.body);
    if (parsed.kind !== 'RESPONSE') break;
    consulted += 1;
    const sent = { id: invoice.id, verifactuStatus: 'SENT' as const, verifactuSubmissionId: invoice.verifactuSubmissionId };
    const record = parsed.records.find((candidate) => candidate.invoiceNumber === invoice.invoiceNumber && candidate.issuerTaxId === invoice.issuerTaxId);
    if (!record) {
      const { count } = await db.invoice.updateMany({ where: sent, data: { verifactuStatus: 'PENDING', sentAt: null } });
      if (count > 0) await db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: invoice.organizationId, action: 'invoice.registration_retry', targetType: 'Invoice', targetId: String(invoice.id), metadataJson: { invoiceNumber: invoice.invoiceNumber, reason: 'NOT_FOUND_AFTER_UNKNOWN' } } });
      continue;
    }
    // Otra huella con el mismo número, o un registro anulado: no es lo que KORUM envió. Se queda para que lo mire una persona (alerta a la hora).
    if ((record.hash !== null && record.hash !== invoice.verifactuHash) || record.state === 'Anulado') continue;
    const status = record.state === 'Correcto' ? 'ACCEPTED' : 'ACCEPTED_WITH_ERRORS';
    const errorText = sanitizeAeatText(record.errorText);
    const { count } = await db.invoice.updateMany({ where: sent, data: { verifactuStatus: status, verifactuErrorCode: record.errorCode, verifactuErrorText: errorText } });
    if (count === 0) continue;
    await db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: invoice.organizationId, action: status === 'ACCEPTED' ? 'invoice.accepted' : 'invoice.registration_issue', targetType: 'Invoice', targetId: String(invoice.id), metadataJson: { invoiceNumber: invoice.invoiceNumber, status, via: 'QUERY' } } });
    if (status === 'ACCEPTED_WITH_ERRORS') await raiseRecordIssue(db, { invoiceId: invoice.id, organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, status, errorCode: record.errorCode, errorText }, now);
  }
  return consulted;
}
