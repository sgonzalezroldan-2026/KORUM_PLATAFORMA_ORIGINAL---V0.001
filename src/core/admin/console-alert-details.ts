/**
 * Lectura del detalle de las alertas de la consola del Super-Admin (`OpsAlert.detailJson`): funciones puras que leen con cuidado un JSON en el que cualquier campo
 * puede faltar o venir mal, para enseñarlo en la portada y para decidir cómo se cierra cada alerta. Sin base de datos.
 */

/** El detalle como objeto; un `null`, una lista o un valor suelto se leen como un objeto vacío. */
export const objectOf = (detail: unknown): Record<string, unknown> => (detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? (detail as Record<string, unknown>) : {});

/** Un recuento o un importe en céntimos del detalle: un entero seguro no negativo, o `null`. */
export const countOf = (source: Record<string, unknown>, key: string): number | null => {
  const value = source[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

/**
 * Facturas (Sprint 5.20b): una pendiente de emitir se cierra sola al emitirla (la tarea `INVOICE_SUBMIT` la reintenta) y la del contracargo de un comercio, con la
 * decisión del Super-Admin («anular» si el banco indica fraude o «mantener», decisión 182). Ninguna se cierra con el botón de siempre.
 */
export function invoiceAlertKind(alert: { type: string; detailJson: unknown }): 'PENDING' | 'CHARGEBACK_DECISION' | null {
  if (alert.type === 'INVOICE_PENDING') return 'PENDING';
  if (alert.type === 'INVOICE_RECTIFY_PENDING' && objectOf(alert.detailJson).cause === 'CHARGEBACK') return 'CHARGEBACK_DECISION';
  return null;
}

/**
 * Una factura pendiente que el reintento no puede emitir por sí solo: la rectificativa de una factura emitida con otro NIF de KORUM (la emite quien emitió la
 * original) o la de una liquidación a una entidad sin un NIF válido. Si no se arregla en la plataforma (vuelve el NIF o la entidad lo corrige), se gestiona fuera y
 * se cierra con una nota, como el dinero que solo se resuelve con Paycomet. Las demás pendientes (faltan los datos del emisor) solo se cierran al emitirse.
 */
export const isManualInvoiceAlert = (alert: { type: string; detailJson: unknown }): boolean =>
  alert.type === 'INVOICE_PENDING' && (objectOf(alert.detailJson).reason === 'ISSUER_CHANGED' || objectOf(alert.detailJson).reason === 'RECIPIENT_TAX_ID');

/** Lo que la alerta del contracargo de un pago de deuda añade: la devolución de lo que sobraba (en curso o hecha dos veces) y las suspensiones que levantó. */
export interface DebtChargebackAlertDetail {
  /** `REFUNDED_BEFORE`: lo que sobraba ya se había devuelto cuando llegó un contracargo del pago entero, así que salió dos veces (ya es pérdida de KORUM en el libro). */
  refund: { kind: 'REFUND_IN_FLIGHT' } | { kind: 'REFUNDED_TWICE'; amountCents: number } | { kind: 'REFUNDED_BEFORE'; amountCents: number } | null;
  liftedSuspensions: number;
  /** Ese pago quitó «Descontad toda la deuda» al saldarla y no vuelve sola. */
  fullDeductionOff: boolean;
  /** La entidad ya estaba cerrada: la deuda no vuelve y lo pierde KORUM (Sprint 5.20c3b, decisión 217). */
  entityClosed: boolean;
  /** Solo `KORUM_PAYMENT_CHARGEBACK` (Sprint 5.20c4): qué se devolvió (una aportación o un servicio) y si el servicio vuelve a estar pendiente de pago. */
  korumPayment: { purpose: 'VOLUNTARY' | 'SERVICE'; outcome: KorumChargebackOutcome; serviceId: number | null; serviceReopened: boolean } | null;
}

/** Lo que deshizo un contracargo de un pago a KORUM: el ingreso (y, en un servicio, su factura con una rectificativa, por emitir o ninguna), o nada si no se aplicó. */
export type KorumChargebackOutcome = 'VOLUNTARY' | 'VOLUNTARY_NOT_APPLIED' | 'SERVICE' | 'SERVICE_RECTIFY_PENDING' | 'SERVICE_NO_INVOICE' | 'SERVICE_INVOICE_OUTSIDE' | 'SERVICE_NOT_APPLIED';

function korumChargebackOutcome(source: Record<string, unknown>, purpose: 'VOLUNTARY' | 'SERVICE'): KorumChargebackOutcome {
  // Sin `appliedCents` (alertas anteriores), aplicado y con la factura anulada: lo de siempre.
  const applied = countOf(source, 'appliedCents') !== 0;
  if (purpose === 'VOLUNTARY') return applied ? 'VOLUNTARY' : 'VOLUNTARY_NOT_APPLIED';
  if (!applied) return 'SERVICE_NOT_APPLIED';
  return source.invoice === 'PENDING' ? 'SERVICE_RECTIFY_PENDING' : source.invoice === 'NONE' ? 'SERVICE_NO_INVOICE' : source.invoice === 'OUTSIDE' ? 'SERVICE_INVOICE_OUTSIDE' : 'SERVICE';
}

export function debtChargebackOf(type: string, detail: unknown): DebtChargebackAlertDetail | null {
  if (type !== 'ENTITY_DEBT_PAYMENT_CHARGEBACK' && type !== 'KORUM_PAYMENT_CHARGEBACK') return null;
  const source = objectOf(detail);
  const twice = countOf(source, 'excessRefundedAfterChargebackCents');
  const before = countOf(source, 'lostRefundCents');
  const refund: DebtChargebackAlertDetail['refund'] = twice !== null && twice > 0 ? { kind: 'REFUNDED_TWICE', amountCents: twice } : source.refundInFlight === true ? { kind: 'REFUND_IN_FLIGHT' } : before !== null && before > 0 ? { kind: 'REFUNDED_BEFORE', amountCents: before } : null;
  const lifted = source.liftedSuspensions;
  const liftedSuspensions = Array.isArray(lifted) ? lifted.filter((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0).length : 0;
  const fullDeductionOff = source.fullDeductionOff === true;
  const entityClosed = source.entityClosed === true;
  if (type === 'KORUM_PAYMENT_CHARGEBACK') {
    // Siempre se explica: qué deshizo KORUM y si el servicio vuelve a estar pendiente.
    const purpose = source.purpose === 'SERVICE' ? 'SERVICE' : 'VOLUNTARY';
    const serviceId = countOf(source, 'serviceId');
    return { refund, liftedSuspensions: 0, fullDeductionOff: false, entityClosed, korumPayment: { purpose, outcome: korumChargebackOutcome(source, purpose), serviceId: serviceId !== null && serviceId > 0 ? serviceId : null, serviceReopened: source.serviceReopened === true } };
  }
  return refund === null && liftedSuspensions === 0 && !fullDeductionOff && !entityClosed ? null : { refund, liftedSuspensions, fullDeductionOff, entityClosed, korumPayment: null };
}

export type InvoiceAlertDetail =
  | { kind: 'PENDING'; target: 'PURCHASE' | 'PAYOUT' | 'ENTITY_DEBT' | 'KORUM_SERVICE'; reason: 'ISSUER_MISSING' | 'ISSUER_CHANGED' | 'RECIPIENT_TAX_ID' | null; manual: boolean }
  | { kind: 'CHARGEBACK_DECISION' };

const PENDING_REASONS = new Set(['ISSUER_MISSING', 'ISSUER_CHANGED', 'RECIPIENT_TAX_ID']);

export function invoiceAlertOf(alert: { type: string; targetType: string | null; detailJson: unknown }): InvoiceAlertDetail | null {
  const kind = invoiceAlertKind(alert);
  if (kind === 'CHARGEBACK_DECISION') return { kind };
  if (kind !== 'PENDING') return null;
  const reason = objectOf(alert.detailJson).reason;
  // La factura a la entidad de una deuda (el cargo por devoluciones, la comisión de un incumplimiento o la de PAYCOMET de un contracargo) no es la de una compra.
  const target =
    alert.targetType === 'EscrowPayout'
      ? 'PAYOUT'
      : alert.targetType === 'EntityDebt' || alert.targetType === 'EntityRefundCharge'
        ? 'ENTITY_DEBT'
        : alert.targetType === 'EntityDebtPayment'
          ? 'KORUM_SERVICE'
          : 'PURCHASE';
  return { kind, target, reason: typeof reason === 'string' && PENDING_REASONS.has(reason) ? (reason as 'ISSUER_MISSING' | 'ISSUER_CHANGED' | 'RECIPIENT_TAX_ID') : null, manual: isManualInvoiceAlert(alert) };
}

export interface RiskAlertDetail {
  kind: 'CHARGEBACKS' | 'REFUNDS';
  count: number;
  charges: number;
  rateBps: number;
  windowDays: number;
}

export interface StuckNoticeDetail {
  notice: 'CHARGEBACK' | 'REFUND';
  order: string | null;
  receivedAt: string | null;
  /** Solo el aviso de devolución repetido: su importe. */
  amountCents: number | null;
}

export function riskOf(type: string, detail: unknown): RiskAlertDetail | null {
  if (type !== 'ENTITY_RISK_RATE') return null;
  const source = objectOf(detail);
  const kind = source.kind === 'CHARGEBACKS' || source.kind === 'REFUNDS' ? source.kind : null;
  const [count, charges, rateBps, windowDays] = [countOf(source, 'count'), countOf(source, 'charges'), countOf(source, 'rateBps'), countOf(source, 'windowDays')];
  if (kind === null || count === null || charges === null || rateBps === null || windowDays === null) return null;
  return { kind, count, charges, rateBps, windowDays };
}

export function stuckNoticeOf(type: string, detail: unknown): StuckNoticeDetail | null {
  if (type !== 'PAYMENT_NOTICE_STUCK' && type !== 'REFUND_NOTICE_REPEATED') return null;
  const source = objectOf(detail);
  // El aviso repetido (Sprint 5.20c3c, N67) es siempre de una devolución, con su importe y la fecha del banco.
  const repeated = type === 'REFUND_NOTICE_REPEATED';
  const notice = repeated ? 'REFUND' : source.notice === 'CHARGEBACK' || source.notice === 'REFUND' ? source.notice : null;
  if (notice === null) return null;
  const text = (key: string, pattern: RegExp) => (typeof source[key] === 'string' && pattern.test(source[key] as string) ? (source[key] as string) : null);
  const date = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
  return { notice, order: text('order', /^[A-Za-z0-9_-]{1,40}$/), receivedAt: text(repeated ? 'bankDate' : 'receivedAt', date), amountCents: repeated ? countOf(source, 'amountCents') : null };
}

/**
 * Envío de facturas a la AEAT (Sprint 5.23): el envío que falla (falta el certificado, la AEAT no atiende o rechaza el envío entero) o el registro de una factura
 * que la AEAT rechaza o acepta con errores. Los textos de la AEAT llegan ya sin NIF ni razón social (`sanitizeAeatText`); aquí solo se acotan.
 */
export type VerifactuAlertDetail =
  | {
      kind: 'FAILING';
      reason: 'CONFIGURATION' | 'OUTAGE' | 'ENVELOPE';
      environment: 'TEST' | 'PRODUCTION';
      failures: number | null;
      pending: number | null;
      errorCode: string | null;
      errorText: string | null;
      /** Claves de los Ajustes que faltan o no se pueden usar. */
      missing: string[];
      nextAttemptAt: string | null;
    }
  | { kind: 'RECORD'; rejected: boolean; invoiceNumber: string | null; errorCode: string | null; errorText: string | null };

const VERIFACTU_FAILING_REASONS = new Set(['CONFIGURATION', 'OUTAGE', 'ENVELOPE']);
const VERIFACTU_MISSING_KEYS = new Set(['invoicing.aeatCertificate', 'invoicing.aeatCertificatePassword', 'ENCRYPTION_PREVIOUS_KEYS']);

export function verifactuAlertOf(type: string, detail: unknown): VerifactuAlertDetail | null {
  const source = objectOf(detail);
  const text = (key: string, pattern: RegExp, max: number) => (typeof source[key] === 'string' && pattern.test(source[key] as string) ? (source[key] as string).slice(0, max) : null);
  const errorCode = text('errorCode', /^[A-Za-z0-9_.-]{1,40}$/, 40);
  const errorText = text('errorText', /\S/, 500);
  if (type === 'VERIFACTU_RECORD_REJECTED' || type === 'VERIFACTU_RECORD_WITH_ERRORS') return { kind: 'RECORD', rejected: type === 'VERIFACTU_RECORD_REJECTED', invoiceNumber: text('invoiceNumber', /^[A-Za-z0-9/_-]{1,60}$/, 60), errorCode, errorText };
  if (type !== 'VERIFACTU_SUBMISSION_FAILING') return null;
  const reason = typeof source.reason === 'string' && VERIFACTU_FAILING_REASONS.has(source.reason) ? (source.reason as 'CONFIGURATION' | 'OUTAGE' | 'ENVELOPE') : 'OUTAGE';
  const missing = Array.isArray(source.missing) ? source.missing.filter((key): key is string => typeof key === 'string' && VERIFACTU_MISSING_KEYS.has(key)) : [];
  return {
    kind: 'FAILING',
    reason,
    environment: source.environment === 'PRODUCTION' ? 'PRODUCTION' : 'TEST',
    failures: countOf(source, 'failures'),
    pending: countOf(source, 'pending'),
    errorCode,
    errorText,
    missing: [...new Set(missing)],
    nextAttemptAt: text('nextAttemptAt', /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/, 40)
  };
}

/**
 * Cadena de huellas de la auditoría (Sprint 5.11a, P18): anotaciones ya selladas que no coinciden con su huella o números que faltan (`TAMPERED`), o anotaciones
 * que una conciliación no terminó de sellar, por volumen o por un fallo (`BACKLOG`), o un sellado o una comprobación que fallaron (`UNCHECKED`). Solo recuentos, números de la cadena y una fecha: nunca el contenido de las anotaciones.
 */
export type AuditChainAlertDetail =
  | { kind: 'TAMPERED'; rows: number; changed: number; person: number; network: number; missing: number; firstSeq: number | null }
  | { kind: 'BACKLOG'; rows: number; oldestAt: string | null }
  | { kind: 'UNCHECKED' };

export function auditChainAlertOf(type: string, detail: unknown): AuditChainAlertDetail | null {
  if (type !== 'AUDIT_CHAIN_BROKEN') return null;
  const source = objectOf(detail);
  if (source.kind === 'UNCHECKED') return { kind: 'UNCHECKED' };
  if (source.kind === 'BACKLOG') {
    const oldestAt = typeof source.oldestAt === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(source.oldestAt) ? source.oldestAt : null;
    return { kind: 'BACKLOG', rows: countOf(source, 'rows') ?? 0, oldestAt };
  }
  const firstSeq = countOf(source, 'firstSeq');
  return {
    kind: 'TAMPERED',
    rows: countOf(source, 'rows') ?? 0,
    changed: countOf(source, 'changed') ?? 0,
    person: countOf(source, 'person') ?? 0,
    network: countOf(source, 'network') ?? 0,
    missing: countOf(source, 'missing') ?? 0,
    firstSeq: firstSeq !== null && firstSeq > 0 ? firstSeq : null
  };
}
