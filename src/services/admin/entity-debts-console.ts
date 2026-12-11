import { debtBlocksPublishing, debtIsInvoiced, debtReference, debtSourceReference, debtStage, displayedDebtStage, fullCollectionAt, fullCollectionShownFrom, governingDebt, type DebtAdjustReason, type DebtRules, type DebtStage } from '@/core/finance/entity-debt-rules';
import { debtsWithPendingInvoice, unissuedChargebackFeeRemaining } from '@/services/invoicing/chargeback-fee-invoice';
import type { EntityBreachKind, EntityBreachReason, EntityDebtMovementKind, EntityDebtOrigin } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { loadGlobalDebtRules } from '@/services/debts/entity-debts';

/**
 * Lo que ve el Super-Admin en «Deudas» (Sprint 5.20c, decisión 190): las deudas vivas de todas las entidades, de la más antigua a la más nueva, con lo que
 * queda, su plazo, su etapa (en plazo, vencida o cobro entero; cuando una entidad debe varias, la del cobro la decide la más antigua, decisión 191) y si bloquea
 * publicar; y las saldadas de los últimos 90 días. Cada una con sus movimientos (lo
 * descontado de cada liquidación, lo rebajado y lo que se dejó de reclamar), sin datos de personas.
 */

export interface DebtMovementView {
  kind: EntityDebtMovementKind;
  amountCents: number;
  createdAt: string;
  reason: DebtAdjustReason | null;
  payoutReference: string | null;
  /** El pedido del pago desde el panel (KE…), en un pago o en su vuelta atrás por un contracargo (Sprint 5.20c2). */
  paymentOrder: string | null;
  rectificationNumber: string | null;
}

export interface DebtConsoleRow {
  id: number;
  reference: string;
  organizationId: string;
  organizationName: string;
  initiativeId: number;
  initiativeTitle: string;
  origin: EntityDebtOrigin;
  sourceReference: string;
  originalCents: number;
  outstandingCents: number;
  noticeAt: string;
  dueAt: string;
  /** Desde qué día cada liquidación la cobra entera (el de la deuda viva más antigua de la entidad, decisión 191). */
  fullCollectionFrom: string;
  stage: DebtStage;
  blocksPublishing: boolean;
  blockLifted: boolean;
  settledAt: string | null;
  /** ¿Lleva factura? El cargo por las devoluciones y la comisión que correspondía de una deuda por incumplimiento: rebajarla pide su rectificativa. */
  invoiced: boolean;
  /** Su factura, si ya se emitió: sin ella, la deuda no se puede rebajar (sí dejar de reclamar). */
  invoiceNumber: string | null;
  /** Lo reclamado tras un contracargo que aún tiene parte de la tasa de PAYCOMET sin rectificar: la rebaja la perdona primero, con su rectificativa (N103). */
  claimFeeLeft: boolean;
  /** Una deuda por incumplimiento que puso KORUM (Sprint 5.20c3): su tipo, su motivo y la explicación que recibió la entidad. */
  breach: { kind: EntityBreachKind; reason: EntityBreachReason; explanation: string; capCents: number | null } | null;
  movements: DebtMovementView[];
}

export interface DebtsConsoleView {
  open: DebtConsoleRow[];
  settled: DebtConsoleRow[];
  outstandingCents: number;
  overdue: number;
  blocking: number;
  fullCollection: number;
  rules: DebtRules;
}

const SETTLED_WINDOW_DAYS = 90;
const SETTLED_LIMIT = 50;

const ROW_SELECT = {
  id: true,
  organizationId: true,
  initiativeId: true,
  origin: true,
  entityRefundChargeId: true,
  chargebackCaseId: true,
  originalCents: true,
  outstandingCents: true,
  noticeAt: true,
  originalDueAt: true,
  originalFullCollectionAt: true,
  dueAt: true,
  publishBlockLiftedAt: true,
  settledAt: true,
  organization: { select: { name: true } },
  initiative: { select: { title: true } },
  breachKind: true,
  breachReason: true,
  breachExplanation: true,
  breachCapCents: true,
  entityRefundCharge: { select: { invoices: { where: { invoiceType: 'F1' as const }, select: { invoiceNumber: true }, take: 1 } } },
  invoices: { where: { invoiceType: 'F1' as const }, select: { invoiceNumber: true }, take: 1 },
  chargebackCase: { select: { claimFeeCents: true } },
  movements: { orderBy: { id: 'asc' as const }, select: { kind: true, amountCents: true, createdAt: true, reason: true, payoutId: true, fundPayoutId: true, invoice: { select: { invoiceNumber: true } }, debtPayment: { select: { paycometOrder: true } } } }
} as const;

export async function loadDebtsConsole(db: Db, now: Date = new Date()): Promise<DebtsConsoleView> {
  const since = new Date(now.getTime() - SETTLED_WINDOW_DAYS * 86_400_000);
  const [rules, open, settled] = await Promise.all([
    loadGlobalDebtRules(db),
    db.entityDebt.findMany({ where: { settledAt: null }, orderBy: [{ noticeAt: 'asc' }, { id: 'asc' }], select: ROW_SELECT }),
    db.entityDebt.findMany({ where: { settledAt: { gte: since } }, orderBy: { settledAt: 'desc' }, take: SETTLED_LIMIT, select: ROW_SELECT })
  ]);
  type Row = (typeof open)[number];
  // La deuda viva más antigua de cada entidad decide la etapa del cobro de todas las suyas y desde cuándo se cobran enteras (decisión 191).
  const governing = new Map<string, { stage: DebtStage; fullAt: Date }>();
  for (const organizationId of new Set(open.map((row) => row.organizationId))) {
    const oldest = governingDebt(open.filter((row) => row.organizationId === organizationId));
    if (oldest) governing.set(organizationId, { stage: debtStage(oldest, now), fullAt: fullCollectionAt(oldest) });
  }
  // La tasa de un contracargo lleva factura si ya se emitió o si sigue pendiente de emitir (no si se rebajó entera mientras esperaba).
  const pendingFeeInvoices = await debtsWithPendingInvoice(db, [...open, ...settled].filter((row) => row.origin === 'CHARGEBACK_CLAIM' && row.invoices.length === 0).map((row) => row.id));
  // Lo que queda de la tasa según el libro, solo en las vivas que la llevan (son pocas): con todo rectificado, la rebaja ya no lleva factura (N103).
  const feeLeft = new Set<number>();
  for (const row of open) {
    const claimFeeCents = row.chargebackCase?.claimFeeCents ?? 0;
    if (row.origin !== 'CHARGEBACK_CLAIM' || claimFeeCents <= 0) continue;
    const remaining = await unissuedChargebackFeeRemaining(db, row.id, claimFeeCents).catch((error: unknown) => {
      if (error instanceof RangeError) return [];
      throw error;
    });
    if (remaining.some((line) => line.totalAmountCents > 0)) feeLeft.add(row.id);
  }
  const view = (row: Row): DebtConsoleRow => {
    const entity = row.settledAt === null ? governing.get(row.organizationId) : undefined;
    return {
    id: row.id,
    reference: debtReference(row.id),
    organizationId: row.organizationId,
    organizationName: row.organization.name,
    initiativeId: row.initiativeId,
    initiativeTitle: row.initiative.title,
    origin: row.origin,
    sourceReference: debtSourceReference(row),
    originalCents: row.originalCents,
    outstandingCents: row.outstandingCents,
    noticeAt: row.noticeAt.toISOString(),
    dueAt: row.dueAt.toISOString(),
    fullCollectionFrom: fullCollectionShownFrom(entity?.fullAt ?? fullCollectionAt(row)).toISOString(),
    stage: displayedDebtStage(debtStage(row, now), entity?.stage ?? 'IN_TERM'),
    blocksPublishing: debtBlocksPublishing(row, now),
    blockLifted: row.publishBlockLiftedAt !== null,
    settledAt: row.settledAt?.toISOString() ?? null,
    // Lo reclamado tras un contracargo lleva factura si incluye la tasa de PAYCOMET (Sprint 5.20c3d, decisión 225): su número o «Pendiente de emitir».
    invoiced: debtIsInvoiced(row, pendingFeeInvoices),
    invoiceNumber: row.entityRefundCharge?.invoices[0]?.invoiceNumber ?? row.invoices[0]?.invoiceNumber ?? null,
    claimFeeLeft: feeLeft.has(row.id),
    breach:
      row.origin === 'BREACH' && row.breachKind && row.breachReason && row.breachExplanation
        ? { kind: row.breachKind, reason: row.breachReason, explanation: row.breachExplanation, capCents: row.breachCapCents }
        : null,
    movements: row.movements.map((movement) => ({
      kind: movement.kind,
      amountCents: movement.amountCents,
      createdAt: movement.createdAt.toISOString(),
      reason: movement.reason,
      // De una liquidación de campaña (LQ) o, desde el Sprint 5.20c2b, del Fondo de actividades (FA).
      payoutReference: movement.payoutId !== null ? `LQ-${movement.payoutId}` : movement.fundPayoutId !== null ? `FA-${movement.fundPayoutId}` : null,
      paymentOrder: movement.debtPayment?.paycometOrder ?? null,
      rectificationNumber: movement.invoice?.invoiceNumber ?? null
    }))
    };
  };
  const rows = open.map(view);
  return {
    open: rows,
    settled: settled.map(view),
    outstandingCents: rows.reduce((sum, row) => sum + row.outstandingCents, 0),
    overdue: rows.filter((row) => row.stage !== 'IN_TERM').length,
    blocking: rows.filter((row) => row.blocksPublishing).length,
    fullCollection: rows.filter((row) => row.stage === 'FULL').length,
    rules
  };
}

/** Deudas vivas, para el aviso del cuadro de mandos de la consola. */
export const countOpenDebts = (db: Db): Promise<number> => db.entityDebt.count({ where: { settledAt: null } });
