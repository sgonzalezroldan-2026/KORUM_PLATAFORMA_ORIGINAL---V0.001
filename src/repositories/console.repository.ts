import type { Prisma } from '@/generated/prisma/client';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadBiSnapshot, type BiSnapshot } from '@/services/admin/bi-snapshot';
import { loadInitiativePopup, type InitiativePopupView } from '@/services/admin/initiative-popup';
import { listOrganizationsForConsole, loadOrganization360, type Org360View, type OrgListRow } from '@/services/admin/org-360-data';
import { loadPricingHealth, type PricingHealthView } from '@/services/admin/pricing-health-data';
import type { BiFilters } from '@/core/finance/bi-summary';
import { authorizeConsoleSession, invoiceAlertKind, isManualInvoiceAlert, requeueTemplateOf, resolvableIdOf } from '@/services/admin/console-alerts.service';
import { loadConsoleSupport, type ConsoleSupportView } from '@/services/admin/console-support.service';
import { loadExemptCampaigns, type ExemptCampaignRow } from '@/services/admin/exempt-campaigns';
import { loadExemptPayouts, type ExemptPayoutRow } from '@/services/admin/exempt-payouts';
import { countPendingExemptReviews, loadExemptReviewTray, type ExemptReviewTrayItem } from '@/services/admin/exempt-review-tray';
import { loadGlobalRulesView, loadMedalsView, type GlobalRulesView, type MedalsView } from '@/services/admin/global-rules.service';
import { loadGoalCaps } from '@/services/admin/goal-cap.service';
import { loadChargebackFee } from '@/services/admin/chargeback-fee.service';
import { loadRefundCosts } from '@/services/admin/refund-cost-facts';
import type { RefundCostSummary, RiskThresholds } from '@/core/finance/refund-costs';
import { countOpenChargebackCases, loadChargebackCases, type ChargebackCasesView } from '@/services/admin/chargeback-cases.service';
import { loadPendingReviewReturns, type PendingReviewReturnView } from '@/services/admin/chargeback-case-reviews.service';
import { PLEDGE_FEE_REFUND_REASON } from '@/services/payments/payment-reversals';
import { loadHeldRefunds, type HeldRefundView } from '@/services/admin/held-refunds.service';
import { countOpenDebts, loadDebtsConsole, type DebtsConsoleView } from '@/services/admin/entity-debts-console';
import { loadGlobalDebtRules } from '@/services/debts/entity-debts';
import type { DebtRules } from '@/core/finance/entity-debt-rules';
import { heldRefundOfAlert } from '@/core/finance/partial-refund-review-rules';
import { loadSplitsToResolve, type SplitToResolve } from '@/services/admin/payout-review.service';
import { loadSettingsView, type SettingsView, type SettingsViewOptions } from '@/services/admin/platform-settings-view';
import type { SettingsRuntime } from '@/services/admin/settings-runtime';
import { authorizeSuperadmin, recordAudit, recordKorumEntityAccess, TenantAccessError, type SessionActor } from './tenant-guard';
import { loadReviewedNotices, type ReviewedNoticeView } from '@/services/admin/stuck-notices.service';

/**
 * Lecturas transversales de la consola del Super-Admin. Cada una pasa por `authorizeSuperadmin` (403 y `AuditLog` a cualquier otra sesión;
 * `superadmin.access` al Super-Admin). La consola completa (BI, ficha 360º, ajustes) llega con los sprints 5.x.
 */


export interface ConsoleAlert {
  id: string;
  type: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  occurrences: number;
  lastSeenAt: Date;
  organization: { id: string; name: string } | null;
  /** Solo `RECONCILIATION_MISMATCH`: qué descuadre es (`MISSING_LOCALLY`, `AMOUNT_MISMATCH`…). */
  kind: string | null;
  /** Solo `REFUND_STUCK` e `INVOICE_STUCK`: el cobro o la factura que se resuelve a mano. */
  resolvableId: number | null;
  /** Solo `REFUND_STUCK`: la devolución es de lo que sobró de un pago de deuda (Sprint 5.20c2), no de una aportación. */
  debtPayment: boolean;
  /** Solo `REFUND_STUCK` (Sprint 5.20c3c, N67): el pedido y el importe de la devolución, para comprobarla en PAYCOMET antes de resolverla. */
  stuckRefund: StuckRefundFacts | null;
  /** Solo la de una devolución parcial retenida (`PARTIAL_REFUND_HELD:{cobro}`, Sprint 5.19c): el cobro, para abrirla en «Contracargos». */
  heldRefundId: number | null;
  /** Solo `EMAIL_DELIVERY_FAILED` de una plantilla: se pueden volver a poner en cola sus mensajes fallidos (Sprint 5.2). */
  requeueTemplate: string | null;
  /** Solo `PAYOUT_BLOCKED` y `ACTIVITY_FUND_WINDOW`: las cifras del caso para enseñarlas junto al procedimiento (importes en céntimos, sin datos personales). */
  figures: AlertFigures | null;
  /** Solo `AUTO_DELIVERY_BLOCKED` (Sprint 5.19a2): a qué le toca la entrega automática, desde cuándo y qué la impide. */
  autoDelivery: AutoDeliveryAlert | null;
  /** Solo `ENTITY_RISK_RATE` (Sprint 5.20a3, decisiones 176 y 177): qué se pasó del umbral y con qué cifras. */
  risk: RiskAlertDetail | null;
  /** `PAYMENT_NOTICE_STUCK` (Sprint 5.20a3, N39): el aviso de PAYCOMET que no se pudo procesar; `REFUND_NOTICE_REPEATED` (Sprint 5.20c3c, N67): el aviso repetido. */
  stuckNotice: StuckNoticeDetail | null;
  /** Facturas (Sprint 5.20b): pendiente de emitir (se cierra sola) o la del contracargo de un comercio, que decide el Super-Admin (decisión 182). */
  invoice: InvoiceAlertDetail | null;
  /** Solo `ENTITY_DEBT_PAYMENT_CHARGEBACK` (Sprint 5.20c2): si la devolución de lo que sobraba seguía pedida al llegar, o si PAYCOMET la hizo después. */
  debtChargeback: DebtChargebackAlertDetail | null;
  /** Solo `SUSPENDED_FUNDS_WINDOW` (Sprint 5.20c2b, decisión 207): suspendida solo por una deuda vencida, no se devuelve sola. */
  suspendedForDebtOnly: boolean;
}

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

function korumChargebackOutcome(source: Record<string, Prisma.JsonValue | undefined>, purpose: 'VOLUNTARY' | 'SERVICE'): KorumChargebackOutcome {
  // Sin `appliedCents` (alertas anteriores), aplicado y con la factura anulada: lo de siempre.
  const applied = countOf(source, 'appliedCents') !== 0;
  if (purpose === 'VOLUNTARY') return applied ? 'VOLUNTARY' : 'VOLUNTARY_NOT_APPLIED';
  if (!applied) return 'SERVICE_NOT_APPLIED';
  return source.invoice === 'PENDING' ? 'SERVICE_RECTIFY_PENDING' : source.invoice === 'NONE' ? 'SERVICE_NO_INVOICE' : source.invoice === 'OUTSIDE' ? 'SERVICE_INVOICE_OUTSIDE' : 'SERVICE';
}

export function debtChargebackOf(type: string, detail: Prisma.JsonValue): DebtChargebackAlertDetail | null {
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

export function invoiceAlertOf(alert: { type: string; targetType: string | null; detailJson: Prisma.JsonValue }): InvoiceAlertDetail | null {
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

export interface StuckRefundFacts {
  order: string;
  amountCents: number;
}

/** El pedido y el importe de cada devolución atascada de la bandeja: la de una compra entera, la de lo no gastado de unos vales o la de lo que sobró de un pago de deuda. */
async function loadStuckRefundFacts(db: KorumPrismaClient, alerts: ReadonlyArray<{ type: string; dedupeKey: string; targetType: string | null; resolvableId: number | null }>): Promise<Map<string, StuckRefundFacts>> {
  const stuck = alerts.filter((alert) => alert.type === 'REFUND_STUCK' && alert.resolvableId !== null);
  const contributionIds = stuck.filter((alert) => alert.targetType === 'Contribution').map((alert) => alert.resolvableId as number);
  const paymentIds = stuck.filter((alert) => alert.targetType === 'EntityDebtPayment').map((alert) => alert.resolvableId as number);
  const [charges, payments] = await Promise.all([
    contributionIds.length === 0 ? [] : db.contribution.findMany({ where: { id: { in: contributionIds } }, select: { id: true, paycometOrder: true, totalChargedCents: true, partialRefund: { select: { amountCents: true, reason: true, status: true } } } }),
    paymentIds.length === 0 ? [] : db.entityDebtPayment.findMany({ where: { id: { in: paymentIds } }, select: { id: true, paycometOrder: true, excessCents: true } })
  ]);
  const chargeOf = new Map(charges.map((row) => [row.id, row]));
  const paymentOf = new Map(payments.map((row) => [row.id, row]));
  const facts = new Map<string, StuckRefundFacts>();
  for (const alert of stuck) {
    const id = alert.resolvableId as number;
    if (alert.targetType === 'EntityDebtPayment') {
      const payment = paymentOf.get(id);
      if (payment?.paycometOrder) facts.set(alert.dedupeKey, { order: payment.paycometOrder, amountCents: payment.excessCents });
      continue;
    }
    const charge = chargeOf.get(id);
    if (!charge?.paycometOrder) continue;
    const partial = alert.dedupeKey.startsWith('REFUND_STUCK:partial:');
    if (partial && !charge.partialRefund) continue;
    // La devolución entera no vuelve a devolver la gestión de Mi Hucha ya devuelta en sus 14 días: lo mismo que pide a PAYCOMET (`refundedPledgeFeeCents`).
    const live = charge.partialRefund !== null && charge.partialRefund.status !== 'CANCELLED' ? charge.partialRefund : null;
    const pledgeFeeCents = live?.reason === PLEDGE_FEE_REFUND_REASON ? live.amountCents : 0;
    facts.set(alert.dedupeKey, { order: charge.paycometOrder, amountCents: partial && charge.partialRefund ? charge.partialRefund.amountCents : charge.totalChargedCents - pledgeFeeCents });
  }
  return facts;
}

export interface StuckNoticeDetail {
  notice: 'CHARGEBACK' | 'REFUND';
  order: string | null;
  receivedAt: string | null;
  /** Solo el aviso de devolución repetido: su importe. */
  amountCents: number | null;
}

const objectOf = (detail: Prisma.JsonValue): Record<string, Prisma.JsonValue | undefined> => (detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? detail : {});
const countOf = (source: Record<string, Prisma.JsonValue | undefined>, key: string): number | null => {
  const value = source[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

export function riskOf(type: string, detail: Prisma.JsonValue): RiskAlertDetail | null {
  if (type !== 'ENTITY_RISK_RATE') return null;
  const source = objectOf(detail);
  const kind = source.kind === 'CHARGEBACKS' || source.kind === 'REFUNDS' ? source.kind : null;
  const [count, charges, rateBps, windowDays] = [countOf(source, 'count'), countOf(source, 'charges'), countOf(source, 'rateBps'), countOf(source, 'windowDays')];
  if (kind === null || count === null || charges === null || rateBps === null || windowDays === null) return null;
  return { kind, count, charges, rateBps, windowDays };
}

export function stuckNoticeOf(type: string, detail: Prisma.JsonValue): StuckNoticeDetail | null {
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

export interface AutoDeliveryAlert {
  /** Número de la campaña; `null` si es el Fondo de actividades de la entidad. */
  initiativeId: number | null;
  reason: string | null;
  dueAt: string | null;
}

function autoDeliveryOf(alert: { type: string; targetType: string | null; targetId: string | null; detailJson: Prisma.JsonValue }): AutoDeliveryAlert | null {
  if (alert.type !== 'AUTO_DELIVERY_BLOCKED') return null;
  const source = alert.detailJson !== null && typeof alert.detailJson === 'object' && !Array.isArray(alert.detailJson) ? alert.detailJson : {};
  const text = (key: string, pattern: RegExp) => (typeof source[key] === 'string' && pattern.test(source[key] as string) ? (source[key] as string) : null);
  return {
    initiativeId: alert.targetType === 'Initiative' && alert.targetId !== null && /^\d{1,10}$/.test(alert.targetId) ? Number(alert.targetId) : null,
    reason: text('reason', /^[A-Z_]{1,40}$/),
    dueAt: text('dueAt', /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
  };
}

export interface AlertFigures {
  reason: string | null;
  amountCents: number | null;
  blockedCents: number | null;
  stuckCents: number | null;
  availableCents: number | null;
  deadline: string | null;
}

/** Las cifras de una alerta de dinero bloqueado, leídas con cuidado: el detalle es JSON y cualquier campo puede faltar. */
function figuresOf(type: string, detail: Prisma.JsonValue): AlertFigures | null {
  if (type !== 'PAYOUT_BLOCKED' && type !== 'ACTIVITY_FUND_WINDOW') return null;
  const source = detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
  const cents = (key: string) => (typeof source[key] === 'number' && Number.isSafeInteger(source[key]) ? (source[key] as number) : null);
  const text = (key: string, pattern: RegExp) => (typeof source[key] === 'string' && pattern.test(source[key] as string) ? (source[key] as string) : null);
  return { reason: text('reason', /^[A-Z_]{1,40}$/), amountCents: cents('amountCents'), blockedCents: cents('blockedCents'), stuckCents: cents('stuckCents'), availableCents: cents('availableCents'), deadline: text('deadline', /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/) };
}

/** Última ejecución de cada tarea programada: tipo, estado, cuándo y cuántos intentos. Sin el texto del error (va en la alerta). */
export interface ConsoleJobRun {
  type: string;
  status: string;
  updatedAt: Date;
  attempts: number;
}

/**
 * Última ejecución de cada tarea. La tabla `Job` crece con cada ejecución: se agrupa en la base de datos (una fila por tipo) y solo se leen esas filas,
 * en vez de traer la tabla entera.
 */
async function loadLatestJobRuns(db: KorumPrismaClient): Promise<ConsoleJobRun[]> {
  const latest = await db.job.groupBy({ by: ['type'], _max: { updatedAt: true } });
  const wanted = latest.flatMap((row) => (row._max.updatedAt ? [{ type: row.type, updatedAt: row._max.updatedAt }] : []));
  if (wanted.length === 0) return [];
  const rows = await db.job.findMany({ where: { OR: wanted }, orderBy: [{ type: 'asc' }, { id: 'desc' }], select: { type: true, status: true, updatedAt: true, attempts: true } });
  // Dos ejecuciones con el mismo instante: se queda la última creada.
  const byType = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!byType.has(row.type)) byType.set(row.type, row);
  return [...byType.values()];
}

function detailKind(detail: Prisma.JsonValue): string | null {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const kind = detail.kind;
  return typeof kind === 'string' && /^[A-Z_]{1,40}$/.test(kind) ? kind : null;
}

export async function getConsoleOverview(db: KorumPrismaClient, actor: SessionActor) {
  // Con el segundo factor de la sesión, como el resto de lecturas de la consola: la portada lleva ya los repartos por resolver (pedido y cuenta destino de Paycomet).
  await authorizeConsoleSession(db, actor, 'console.overview', 'Console');
  const [organizations, pendingKyb, rawAlerts, openAlerts, criticalAlerts, jobRuns, supportWaiting] = await Promise.all([
    db.organization.count({ where: { archivedAt: null } }),
    db.organization.count({ where: { archivedAt: null, kybStatus: { in: ['PENDING', 'SUBMITTED'] } } }),
    db.opsAlert.findMany({
      where: { status: 'OPEN' },
      orderBy: [{ severity: 'desc' }, { lastSeenAt: 'desc' }],
      take: 50,
      // Solo el tipo, la gravedad, a qué afecta y cuándo: el detalle (importes, códigos) se abre en su ficha.
      select: { id: true, type: true, severity: true, dedupeKey: true, targetType: true, targetId: true, detailJson: true, occurrences: true, lastSeenAt: true, organization: { select: { id: true, name: true } } }
    }),
    db.opsAlert.count({ where: { status: 'OPEN' } }),
    db.opsAlert.count({ where: { status: 'OPEN', severity: 'CRITICAL' } }),
    loadLatestJobRuns(db),
    // Consultas dirigidas a KORUM que esperan respuesta: el contador del enlace «Soporte» (Sprint 5.3).
    db.supportTicket.count({ where: { target: 'SUPERADMIN', status: { in: ['OPEN', 'IN_PROGRESS'] } } })
  ]);
  const stuckRefunds = await loadStuckRefundFacts(db, rawAlerts.map((alert) => ({ ...alert, resolvableId: resolvableIdOf(alert) })));
  const alerts: ConsoleAlert[] = rawAlerts.map((alert) => {
    // El caso que cierra la alerta: la misma tabla con la que el botón genérico se niega a cerrarla.
    const resolvableId = resolvableIdOf(alert);
    return {
      id: alert.id,
      type: alert.type,
      severity: alert.severity,
      occurrences: alert.occurrences,
      lastSeenAt: alert.lastSeenAt,
      organization: alert.organization,
      kind: alert.type === 'RECONCILIATION_MISMATCH' ? detailKind(alert.detailJson) : null,
      resolvableId,
      debtPayment: alert.targetType === 'EntityDebtPayment',
      stuckRefund: stuckRefunds.get(alert.dedupeKey) ?? null,
      heldRefundId: heldRefundOfAlert(alert.dedupeKey),
      requeueTemplate: alert.type === 'EMAIL_DELIVERY_FAILED' ? requeueTemplateOf(alert.dedupeKey) : null,
      figures: figuresOf(alert.type, alert.detailJson),
      autoDelivery: autoDeliveryOf(alert),
      risk: riskOf(alert.type, alert.detailJson),
      stuckNotice: stuckNoticeOf(alert.type, alert.detailJson),
      invoice: invoiceAlertOf(alert),
      debtChargeback: debtChargebackOf(alert.type, alert.detailJson),
      suspendedForDebtOnly: alert.type === 'SUSPENDED_FUNDS_WINDOW' && objectOf(alert.detailJson).debtOnly === 1
    };
  });
  const jobs: ConsoleJobRun[] = jobRuns;
  const [activityFunds, splitsToResolve, exemptReviews, openChargebacks, openDebts] = await Promise.all([listActivityFunds(db), loadSplitsToResolve(db), countPendingExemptReviews(db, new Date()), countOpenChargebackCases(db), countOpenDebts(db)]);
  return { organizations, pendingKyb, alerts, openAlerts, criticalAlerts, jobs, activityFunds, splitsToResolve, supportWaiting, exemptReviews, openChargebacks, openDebts };
}

/**
 * Campañas al 0 % por revisar (Sprint 5.18a3, decisión 138): las pendientes, con lo que se envió y su justificante, y las que ya recaudan al 0 % con cómo se
 * publicaron y si su texto cambió, y sus liquidaciones, para comprobar que el dinero fue al destino declarado (Sprint 5.20c3, N32). Con el segundo factor de la
 * sesión; abrirla queda en la auditoría. Decidir pide además el segundo factor reciente.
 */
export async function getConsoleExemptReviews(db: KorumPrismaClient, actor: SessionActor): Promise<{ pending: ExemptReviewTrayItem[]; published: ExemptCampaignRow[]; payouts: ExemptPayoutRow[] }> {
  await authorizeConsoleSession(db, actor, 'console.exempt_reviews', 'Initiative');
  const [pending, published, payouts] = await Promise.all([loadExemptReviewTray(db), loadExemptCampaigns(db), loadExemptPayouts(db)]);
  return { pending, published, payouts };
}

/**
 * Contracargos en revisión (Sprint 5.19b, decisión 53): los abiertos, con lo que hace falta para discutirlos con el banco, y los últimos cerrados. Con el segundo
 * factor de la sesión; abrirla queda en la auditoría. Cerrar un caso pide además el segundo factor reciente.
 */
export async function getConsoleChargebacks(
  db: KorumPrismaClient,
  actor: SessionActor,
  focusId: number | null = null
): Promise<ChargebackCasesView & { heldRefunds: HeldRefundView[]; pendingReturns: PendingReviewReturnView[] }> {
  await authorizeConsoleSession(db, actor, 'console.chargebacks', 'Console');
  // En la misma página, las devoluciones parciales retenidas por un contracargo o una devolución por otro importe (Sprint 5.19c) y las transferencias que KORUM
  // debe a una entidad tras revisar un contracargo a su favor (Sprint 5.20c3c).
  const [cases, heldRefunds, pendingReturns] = await Promise.all([loadChargebackCases(db, focusId), loadHeldRefunds(db), loadPendingReviewReturns(db)]);
  return { ...cases, heldRefunds, pendingReturns };
}

/**
 * Deudas de las entidades con KORUM (Sprint 5.20c, decisión 190): las vivas, con su etapa y sus movimientos, y las saldadas de los últimos 90 días. Con el
 * segundo factor de la sesión; abrirla queda en la auditoría. Cambiar una deuda pide además el segundo factor reciente.
 */
export async function getConsoleDebts(db: KorumPrismaClient, actor: SessionActor): Promise<DebtsConsoleView> {
  await authorizeConsoleSession(db, actor, 'console.debts', 'Console');
  return loadDebtsConsole(db);
}

/** Negocio de la consola: ingresos reales (libro mayor) y proyectados, tablas y alertas 💎 / 🚨 (Sprint 5.1). */
export async function getConsoleBusiness(db: KorumPrismaClient, actor: SessionActor, filters: BiFilters): Promise<BiSnapshot> {
  await authorizeSuperadmin(db, actor, 'console.business', 'Console');
  // El negocio filtrado por una entidad enseña sus campañas y sus importes: queda en su lista de accesos (`L-065`).
  if (filters.organizationId && (await db.organization.count({ where: { id: filters.organizationId } })) > 0) {
    await recordKorumEntityAccess(db, actor, filters.organizationId, 'console.business', { targetType: 'Organization', targetId: filters.organizationId });
  }
  return loadBiSnapshot(db, filters);
}

/** Los avisos de PAYCOMET revisados a mano, para poder deshacer la revisión (Sprint 5.20c3d, decisión 228). */
export async function getReviewedNotices(db: KorumPrismaClient, actor: SessionActor): Promise<ReviewedNoticeView[]> {
  await authorizeSuperadmin(db, actor, 'console.reviewed_notices', 'Console');
  return loadReviewedNotices(db);
}

/** Lo que cuestan a KORUM las devoluciones y los contracargos, de toda la plataforma (Sprint 5.20a3, decisión 72). No sigue los filtros del negocio. */
export async function getRefundCosts(db: KorumPrismaClient, actor: SessionActor): Promise<RefundCostSummary> {
  await authorizeSuperadmin(db, actor, 'console.refund_costs', 'Console');
  return loadRefundCosts(db);
}

/** Ficha ejecutiva de una iniciativa (pop-up de las tablas, Sprint 5.2). `null` si no existe. */
export async function getInitiativePopup(db: KorumPrismaClient, actor: SessionActor, initiativeId: number): Promise<InitiativePopupView | null> {
  // Una acción de servidor se puede llamar sin pasar por la página: aquí también se exige el segundo factor de la sesión, no solo en el `layout`.
  await authorizeConsoleSession(db, actor, 'console.initiative_popup', 'Initiative');
  const view = await loadInitiativePopup(db, initiativeId);
  // Qué iniciativa de qué entidad se abrió, no solo que se entró a la consola.
  if (view) await recordAudit(db, actor, { action: 'superadmin.access', organizationId: view.row.organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { operation: 'console.initiative_popup' } }, { required: true });
  return view;
}

/** Entidades de la plataforma para elegir ficha 360º (Sprint 5.2). */
export async function getConsoleOrganizations(db: KorumPrismaClient, actor: SessionActor): Promise<OrgListRow[]> {
  await authorizeSuperadmin(db, actor, 'console.organizations', 'Organization');
  return listOrganizationsForConsole(db);
}

/** Ficha 360º de una entidad: titular, KYB, tarifas, categorías, facturas y negocio. `null` si no existe. Lo abierto queda en la auditoría (`superadmin.access`). */
export async function getOrganization360(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<Org360View | null> {
  await authorizeSuperadmin(db, actor, 'console.organization_360', 'Organization');
  const view = await loadOrganization360(db, organizationId);
  if (view) await recordAudit(db, actor, { action: 'superadmin.access', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { operation: 'console.organization_360' } }, { required: true });
  return view;
}

/** Avisos de las reglas de precio (cabecera de la consola y portada). */
export async function getConsolePricingHealth(db: KorumPrismaClient, actor: SessionActor): Promise<PricingHealthView> {
  await authorizeSuperadmin(db, actor, 'console.pricing_health', 'Console');
  return loadPricingHealth(db);
}

/**
 * Fondos de actividades con dinero o con una liquidación sin terminar (Sprint 4.2f): saldo leído del libro (`ORG_ACTIVITY_FUND`) y estado de su última
 * liquidación abierta. Sin datos de los comercios. Quien llama ya pasó `authorizeSuperadmin`.
 */
async function listActivityFunds(db: KorumPrismaClient) {
  const [entries, open] = await Promise.all([
    db.escrowLedgerEntry.groupBy({ by: ['organizationId', 'direction'], where: { account: 'ORG_ACTIVITY_FUND', organizationId: { not: null } }, _sum: { amountCents: true } }),
    db.activityFundPayout.findMany({ where: { status: { in: ['PENDING_DOUBLE_CHECK', 'APPROVED', 'PROCESSING', 'FAILED'] } }, orderBy: { id: 'desc' }, select: { organizationId: true, status: true, amountCents: true, autoDeliveredAt: true } })
  ]);
  const balance = new Map<string, number>();
  for (const row of entries) {
    if (row.organizationId === null) continue;
    const cents = row._sum.amountCents ?? 0;
    balance.set(row.organizationId, (balance.get(row.organizationId) ?? 0) + (row.direction === 'CREDIT' ? cents : -cents));
  }
  const ids = [...new Set([...[...balance].filter(([, cents]) => cents !== 0).map(([id]) => id), ...open.map((payout) => payout.organizationId)])];
  if (ids.length === 0) return [];
  const organizations = await db.organization.findMany({ where: { id: { in: ids } }, orderBy: { name: 'asc' }, take: 50, select: { id: true, name: true, slug: true } });
  return organizations.map((organization) => {
    const payout = open.find((entry) => entry.organizationId === organization.id) ?? null;
    return { name: organization.name, slug: organization.slug, balanceCents: balance.get(organization.id) ?? 0, openPayout: payout ? { status: payout.status, amountCents: payout.amountCents, automatic: payout.autoDeliveredAt !== null } : null };
  });
}

/** Todo lo que pinta el motor de reglas (`/admin/reglas`, Sprint 5.3): reglas, medallas, categorías globales, avisos de precios y campañas al 0 % por revisar. */
export interface ConsoleRulesView {
  rules: GlobalRulesView;
  medals: MedalsView;
  categories: Array<{ name: string; icon: string; rule: 'EXEMPT' | 'BRACKETS' }>;
  pricing: PricingHealthView;
  exemptCampaigns: ExemptCampaignRow[];
  /** Meta máxima global (Sprint 5.18b, decisión 146). `null`: sin límite. */
  goalCapCents: number | null;
  /** Tasa de PAYCOMET por cada contracargo (Sprint 5.19b, decisión 72), en céntimos. */
  chargebackFeeCents: number;
  /** Campañas al 0 % por curso del motor de reglas (Sprint 5.20a2, decisión 166). */
  exemptCampaignsPerYear: number;
  /** Coste de PAYCOMET por cada devolución confirmada (Sprint 5.20a3, decisión 175), en céntimos. */
  refundFeeCents: number;
  /** Umbrales de los avisos de riesgo de cada entidad (Sprint 5.20a3, decisiones 176 a 178). */
  riskThresholds: RiskThresholds;
  /** Umbrales de las deudas de las entidades (Sprint 5.20c, decisión 191). */
  debtRules: DebtRules;
}

export async function getConsoleRules(db: KorumPrismaClient, actor: SessionActor): Promise<ConsoleRulesView> {
  await authorizeConsoleSession(db, actor, 'console.rules', 'Console');
  const [rules, medals, categories, pricing, exemptCampaigns, goalCaps, chargebackFeeCents, slots, debtRules] = await Promise.all([
    loadGlobalRulesView(db),
    loadMedalsView(db),
    db.globalCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { name: true, icon: true, rule: true } }),
    loadPricingHealth(db),
    loadExemptCampaigns(db),
    loadGoalCaps(db),
    loadChargebackFee(db),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { exemptCampaignsPerYear: true, refundFeeCents: true, chargebackAlertBps: true, chargebackAlertMin: true, refundAlertBps: true, refundAlertMin: true } }),
    loadGlobalDebtRules(db)
  ]);
  const { exemptCampaignsPerYear, refundFeeCents, ...riskThresholds } = slots;
  return { rules, medals, categories, pricing, exemptCampaigns, goalCapCents: goalCaps.globalCents, chargebackFeeCents, exemptCampaignsPerYear, refundFeeCents, riskThresholds, debtRules };
}

/**
 * Ajustes de la plataforma (Sprint 5.4): valores, secretos (solo su pista), textos legales, equipo de Super-Admin, claves de cifrado e historial de cambios. Con el segundo factor de la sesión, como el
 * resto de lecturas de la consola; abrirla queda en la auditoría.
 */
export async function getConsoleSettings(db: KorumPrismaClient, actor: SessionActor, runtime: SettingsRuntime, options: Omit<SettingsViewOptions, 'actorUserId'>): Promise<SettingsView> {
  await authorizeConsoleSession(db, actor, 'console.settings', 'PlatformSetting');
  if (actor.kind !== 'user') throw new TenantAccessError('SUPERADMIN_ONLY');
  return loadSettingsView(db, runtime, { ...options, actorUserId: actor.userId });
}

/** Bandeja de soporte de KORUM (Sprint 5.3): consultas dirigidas a la plataforma, las de las entidades primero. */
export async function getConsoleSupport(db: KorumPrismaClient, actor: SessionActor): Promise<ConsoleSupportView> {
  await authorizeConsoleSession(db, actor, 'console.support', 'SupportTicket');
  return loadConsoleSupport(db);
}

export type { ConsoleSupportView, SplitToResolve };
