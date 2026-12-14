import { debtBlocksPublishing, debtIsInvoiced, debtReference, debtSourceReference, debtStage, displayedDebtStage, fullCollectionAt, fullCollectionShownFrom, governingDebt, ownDebtRules, type DebtRules, type DebtStage } from '@/core/finance/entity-debt-rules';
import { DEBT_PAYMENT_PENDING_MINUTES } from '@/core/finance/entity-debt-payment-rules';
import type { EntityBreachKind, EntityBreachReason, EntityDebtOrigin } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { loadCampaignPayoutRows } from '@/repositories/campaign-payout.repository';
import { loadDebtRules } from '@/services/debts/entity-debts';
import { debtsWithPendingInvoice } from '@/services/invoicing/chargeback-fee-invoice';

/**
 * Lo que la entidad debe a KORUM, en la pantalla de liquidaciones (Sprint 5.20c): sus deudas, cómo se cobran, sus pagos desde el panel y las deudas por
 * incumplimiento ya cerradas, con importes en céntimos y fechas en ISO.
 */

/** Una deuda de la entidad con KORUM sin saldar (Sprint 5.20c): de dónde sale, cuánto queda, hasta cuándo y en qué etapa está. */
export interface EntityDebtView {
  id: number;
  reference: string;
  origin: EntityDebtOrigin;
  /** El cargo (`CD-n`) o el caso de contracargo (`CB-n`) de donde sale; en una deuda por incumplimiento, la propia deuda. */
  sourceReference: string;
  initiativeId: number;
  title: string;
  walletEscrowId: string;
  originalCents: number;
  outstandingCents: number;
  noticeAt: string;
  dueAt: string;
  /** Desde qué día cada liquidación la cobra entera: el de la deuda más antigua, que decide la etapa del cobro (decisión 191). */
  fullCollectionFrom: string;
  /** Su etapa, sin decir más de lo que se cobra de verdad (`displayedDebtStage`). */
  stage: DebtStage;
  /** Vencida y sin levantar: no deja publicar nada nuevo (decisión 192). */
  blocksPublishing: boolean;
  /** Vencida, pero el Super-Admin levantó su bloqueo (decisión 194). */
  blockLifted: boolean;
  /** ¿Lleva factura con su IVA? El cargo por las devoluciones y la comisión que correspondía de una deuda por incumplimiento; no lo reclamado ni una penalización. */
  invoiced: boolean;
  /** Su factura, que ya lleva su IVA (Sprint 5.20c2, decisión 188): se cita antes de pagar y se descarga. `null` si no lleva o aún no se ha emitido. */
  invoiceNumber: string | null;
  invoiceId: number | null;
  /** Una deuda por incumplimiento que puso KORUM (Sprint 5.20c3, decisión 196): su tipo, su motivo y su explicación. */
  breach: { kind: EntityBreachKind; reason: EntityBreachReason; explanation: string } | null;
}

/** Una deuda por incumplimiento ya cerrada (Sprint 5.20c3): su factura, si era la comisión que correspondía, o su justificante, si era una penalización. */
export interface ClosedBreachDebtView {
  id: number;
  reference: string;
  title: string;
  walletEscrowId: string;
  kind: EntityBreachKind;
  originalCents: number;
  closedAt: string;
  invoiceId: number | null;
  invoiceNumber: string | null;
}

/** Un pago de deuda desde el panel (Sprint 5.20c2): en curso, cobrado o devuelto por el banco. Su número de pedido es el del justificante. */
export interface DebtPaymentView {
  id: number;
  order: string;
  status: 'PENDING' | 'COMPLETED' | 'CHARGEBACK';
  method: 'CARD' | 'BIZUM';
  amountCents: number;
  appliedCents: number;
  excessCents: number;
  excessRefunded: boolean;
  /** Devuelto por un contracargo: lo que volvió a deberse (Sprint 5.20c3c). Menos que lo aplicado si la deuda ya se había revisado a favor de la entidad. */
  revivedCents: number;
  at: string;
  /** Un pago de deuda; si no, una aportación o un servicio (Sprint 5.20c4), que solo cuenta como pago en curso. */
  debt: boolean;
}

export interface DebtSummaryView {
  debts: EntityDebtView[];
  outstandingCents: number;
  publishBlocked: boolean;
  /** La etapa con la que se cobra hoy de cada liquidación (la de la deuda más antigua, decisión 191); `null` sin deudas. */
  collectionStage: DebtStage | null;
  rules: DebtRules;
  /** Los umbrales son los particulares de la entidad, fijados por KORUM según su riesgo (decisión 209), y no los generales. */
  ownRules: boolean;
  /** «Descontad toda la deuda» (decisión 202): cada liquidación descuenta todo lo que pueda hasta saldarla. */
  fullDeduction: boolean;
  /** Suspendida por una deuda vencida (decisión 207): cada liquidación descuenta primero toda la deuda que quepa, la haya pedido o no. */
  suspendedForDebt: boolean;
  /** Con la baja pedida o el cierre anunciado (decisión 215): cada liquidación descuenta toda la deuda que quepa, salvo la de una campaña al 0 %. */
  leaving: boolean;
  /** Una liquidación (de campaña o del Fondo) espera firmas: pagar cambia lo que se descuenta de ella (hay que pedirla de nuevo) y la marca no se puede cambiar. */
  payoutPending: boolean;
  /** Un pago empezado hace menos de 30 minutos y sin respuesta de PAYCOMET: no se empieza otro (`DEBT_PAYMENT_PENDING_MINUTES`). */
  paymentInProgress: DebtPaymentView | null;
  /** Los pagos cobrados o devueltos por el banco, del más nuevo al más antiguo (los últimos 20). */
  payments: DebtPaymentView[];
  /** Las deudas por incumplimiento ya cerradas, de la más nueva a la más antigua (las últimas 20), con su factura o su justificante. */
  closedBreaches: ClosedBreachDebtView[];
}

type CampaignPayoutRows = Awaited<ReturnType<typeof loadCampaignPayoutRows>>;
type DebtRows = Pick<CampaignPayoutRows, 'debts' | 'debtPayments' | 'closedBreaches' | 'organization' | 'debtSuspended' | 'leaving' | 'fundPayoutPending' | 'ready'>;

/** `debtRules`: las de una campaña que sí paga deuda, si se leyeron al preparar sus cifras; si no, se leen aquí. */
export async function buildDebtSummary(db: KorumPrismaClient, rows: DebtRows, debtRules: DebtRules | null, organizationId: string, now: Date): Promise<DebtSummaryView> {
  const rules = debtRules ?? (await loadDebtRules(db, organizationId));
  const governing = governingDebt(rows.debts);
  const collectionStage = governing ? debtStage(governing, now) : null;
  const governingFull = governing ? fullCollectionAt(governing) : null;
  const pendingFeeInvoices = await debtsWithPendingInvoice(db, rows.debts.filter((row) => row.origin === 'CHARGEBACK_CLAIM' && row.invoices.length === 0).map((row) => row.id));
  const debtViews = rows.debts.map((row): EntityDebtView => ({
    id: row.id,
    reference: debtReference(row.id),
    origin: row.origin,
    sourceReference: debtSourceReference(row),
    initiativeId: row.initiative.id,
    title: row.initiative.title,
    walletEscrowId: row.initiative.walletEscrowId,
    originalCents: row.originalCents,
    outstandingCents: row.outstandingCents,
    noticeAt: row.noticeAt.toISOString(),
    dueAt: row.dueAt.toISOString(),
    fullCollectionFrom: fullCollectionShownFrom(governingFull ?? fullCollectionAt(row)).toISOString(),
    stage: displayedDebtStage(debtStage(row, now), collectionStage ?? 'IN_TERM'),
    blocksPublishing: debtBlocksPublishing({ ...row, settledAt: null }, now),
    blockLifted: row.publishBlockLiftedAt !== null && now.getTime() > row.dueAt.getTime(),
    invoiced: debtIsInvoiced(row, pendingFeeInvoices),
    invoiceNumber: (row.entityRefundCharge?.invoices[0] ?? row.invoices[0])?.invoiceNumber ?? null,
    invoiceId: (row.entityRefundCharge?.invoices[0] ?? row.invoices[0])?.id ?? null,
    breach: row.origin === 'BREACH' && row.breachKind && row.breachReason && row.breachExplanation ? { kind: row.breachKind, reason: row.breachReason, explanation: row.breachExplanation } : null
  }));
  const payments = rows.debtPayments.map(
    (row): DebtPaymentView => ({
      id: row.id,
      order: row.paycometOrder,
      status: row.status === 'PENDING' || row.status === 'CHARGEBACK' ? row.status : 'COMPLETED',
      method: row.paymentMethod === 'BIZUM' ? 'BIZUM' : 'CARD',
      amountCents: row.amountCents,
      appliedCents: row.appliedCents,
      excessCents: row.excessCents,
      excessRefunded: row.excessRefundedAt !== null,
      revivedCents: row.movements.reduce((sum, movement) => sum + movement.amountCents, 0),
      at: (row.chargebackAt ?? row.completedAt ?? row.createdAt).toISOString(),
      debt: row.purpose === 'DEBT'
    })
  );
  const inProgressSince = now.getTime() - DEBT_PAYMENT_PENDING_MINUTES * 60_000;
  const paymentInProgress = payments.find((payment) => payment.status === 'PENDING' && new Date(payment.at).getTime() > inProgressSince) ?? null;
  return {
    debts: debtViews,
    outstandingCents: debtViews.reduce((sum, debt) => sum + debt.outstandingCents, 0),
    publishBlocked: debtViews.some((debt) => debt.blocksPublishing),
    collectionStage,
    rules,
    ownRules: ownDebtRules(rows.organization) !== null,
    fullDeduction: rows.organization.debtFullDeductionAt !== null,
    // Solo si queda alguna deuda vencida: es lo que, pagado con una liquidación, levanta la suspensión (decisión 207). Sin ninguna, la levanta KORUM.
    suspendedForDebt: rows.debtSuspended && rows.debts.some((debt) => debt.dueAt.getTime() < now.getTime()),
    leaving: rows.leaving && rows.debts.length > 0,
    // Una liquidación pedida de una campaña al 0 % no descuenta deuda (decisión 211): no impide «Descontad toda la deuda».
    payoutPending: rows.fundPayoutPending || rows.ready.some((initiative) => initiative.payout?.status === 'PENDING_DOUBLE_CHECK' && initiative.payout.voidedByReopenAt === null && initiative.exemptPurposeType === null),
    paymentInProgress,
    payments: payments.filter((payment) => payment.status !== 'PENDING' && payment.debt),
    closedBreaches: rows.closedBreaches.flatMap((row): ClosedBreachDebtView[] =>
      row.breachKind && row.settledAt
        ? [
            {
              id: row.id,
              reference: debtReference(row.id),
              title: row.initiative.title,
              walletEscrowId: row.initiative.walletEscrowId,
              kind: row.breachKind,
              originalCents: row.originalCents,
              closedAt: row.settledAt.toISOString(),
              invoiceId: row.invoices[0]?.id ?? null,
              invoiceNumber: row.invoices[0]?.invoiceNumber ?? null
            }
          ]
        : []
    )
  };
}
