import { debtBlocksPublishing, debtReference, debtStage, displayedDebtStage, fullCollectionAt, fullCollectionShownFrom, governingDebt, ownDebtRules, type DebtRules, type DebtStage } from '@/core/finance/entity-debt-rules';
import { breachHasInvoice } from '@/core/finance/entity-breach-debt-rules';
import { debtsWithPendingInvoice } from '@/services/invoicing/chargeback-fee-invoice';
import { autoDeliveryDueAt, autoDeliveryIsDue, candidateCharges } from '@/core/payouts/auto-delivery-rules';
import { isPayoutInvoiceValid, payoutFiguresMatch, payoutRequestAgainReason, payoutWindow, type DebtCollectionInput, type PayoutRequestAgainReason } from '@/core/payouts/campaign-payout-rules';
import { declaredPurposeOf, type DeclaredPurpose } from '@/core/studio/exempt-review-rules';
import { evaluateDoubleCheck, requiredRolesFor, type SignerRole } from '@/core/security/double-check-evaluation';
import { payoutDigestFor } from '@/core/security/signature-hash';
import type { EntityBreachKind, EntityBreachReason, EntityDebtOrigin } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadCampaignPayoutRows, openPayoutChallengeOf } from '@/repositories/campaign-payout.repository';
import { findPayoutRequestBlockingSuspension } from '@/repositories/entity-standing';
import { listSigners } from '@/repositories/organization.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { DEBT_PAYMENT_PENDING_MINUTES } from '@/core/finance/entity-debt-payment-rules';
import { loadDebtRules } from '@/services/debts/entity-debts';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { payoutCandidates } from '@/services/payments/payout-candidates';
import { BLOCKED_PAYOUT_SPLIT_MESSAGES } from '@/services/payments/split-transfer.service';
import { payoutBlockers, type PayoutBlocker } from '@/services/payouts/payout-readiness';
import type { DoubleCheckSlot } from './approvals-data';

/**
 * La pantalla de liquidaciones de una entidad (Sprint 4.4a) preparada para la vista: importes en céntimos y fechas en ISO. Las firmas de una liquidación
 * pendiente se comprueban **en el servidor** (huella, cargo vigente, personas distintas), igual que al aprobar: el panel no se fía de que exista una fila.
 */

export interface PendingPayoutView {
  id: number;
  reference: string;
  destinationType: 'ORGANIZATION' | 'PROVIDER';
  beneficiaryName: string;
  ibanBank: string | null;
  ibanLast4: string | null;
  /** Quién la pidió o la cambió por última vez (auditoría de seguridad del 4.4a, I1). */
  requestedBy: string | null;
  netPaidCents: number;
  /** Quien la pidió marcó que el dinero se destina a lo que describe la campaña (Sprint 5.19, decisión 149). Las anteriores no la llevan. */
  purposeConfirmed: boolean;
  /** Tal como está no se puede firmar ni aprobar (iba a un proveedor, o le falta esa confirmación): hay que pedirla de nuevo. La misma regla que el servidor. */
  requestAgain: PayoutRequestAgainReason | null;
  /** Justificante opcional (factura, proforma, albarán…). */
  invoice: { fileId: string; mimeType: string; sizeBytes: number } | null;
  /** El justificante adjunto sigue siendo válido (de la entidad, sin borrar); si no, nadie puede firmar hasta adjuntar otro o quitarlo. */
  invoiceValid: boolean;
  /** Las cifras ya no cuadran con lo recaudado (un contracargo): hay que volver a pedirla, y a firmarla. */
  stale: boolean;
  updatedAt: string;
  signed: number;
  slots: DoubleCheckSlot[];
  mySlotOpen: boolean;
  myChallengeExpiresAt: string | null;
}

export interface ReadyInitiativeView {
  id: number;
  title: string;
  walletEscrowId: string;
  format: 'BUDGET' | 'TICKETING';
  raisedCents: number;
  goalCents: number;
  netPaidCents: number;
  /** Lo que retiene KORUM: su comisión ya rebajada en la bonificación del Auto-Impulso (`selfBoostCents`), si la hay. */
  korumFeeCents: number;
  /**
   * Bonificación comercial de KORUM sobre su comisión (Auto-Impulso, Sprint 5.21, decisiones 81 y 237): lo que faltaba para la meta al cerrar, que KORUM deja de
   * cobrar. La pantalla enseña la comisión entera y esta línea en negativo; 0 si no hay.
   */
  selfBoostCents: number;
  gatewayInGoalCents: number;
  /** Reserva adicional del proyecto (Sprint 5.17b): lo recaudado de más, su comisión (ya dentro de `korumFeeCents`) y el coste real de su pasarela. */
  surplus: { surplusCents: number; surplusFeeCents: number; surplusGatewayCents: number; surplusNetCents: number };
  /** Campaña al 0 %: el destino que declaró al publicarse y a quién se pagará, a la vista de quien pide y de quien firma (decisión 143). */
  declared: DeclaredPurpose | null;
  /**
   * Lo que la entidad paga por las devoluciones que provocó en esta venta (Sprint 5.20b2, decisiones 179 y 184): lo que se descuenta del neto y lo que quedaría
   * como deuda. `null` si no hay cargo.
   */
  entityCharge: { refunds: number; totalCents: number; deductedCents: number; debtCents: number } | null;
  /** Lo que se descontaría hoy de las deudas de la entidad con KORUM (Sprint 5.20c, decisión 191) y con qué etapa. `null` si no debe nada. */
  debtCollection: { collectedCents: number; stage: DebtStage } | null;
  blockers: PanelPayoutBlocker[];
  window: { deadline: string; daysLeft: number } | null;
  /**
   * Día en que, si nadie la ha liquidado, la plataforma entrega sola todo el dinero a la cuenta de la entidad (Sprint 5.19a2, decisión 148): cinco días antes
   * de que venza la ventana del cobro más antiguo del que queda algo por repartir, que puede ser el de un comercio llevado a la campaña.
   */
  autoDeliveryAt: string | null;
  /** Ese día ya ha llegado y la campaña sigue sin liquidar: algo impide la entrega (la consola lo ve como alerta) y saldrá cuando se resuelva. */
  autoDeliveryDue: boolean;
  pending: PendingPayoutView | null;
}

export type HistoryStatus = 'APPROVED' | 'PROCESSING' | 'EXECUTED' | 'FAILED';

export interface PayoutHistoryView {
  id: number;
  reference: string;
  initiativeId: number;
  title: string;
  walletEscrowId: string;
  status: HistoryStatus;
  destinationType: 'ORGANIZATION' | 'PROVIDER';
  beneficiaryName: string;
  ibanBank: string | null;
  ibanLast4: string | null;
  netPaidCents: number;
  doneCents: number;
  /** Entrega automática: la aprobó la plataforma, sin firmas ni casilla del destino, a cinco días del final del plazo de PAYCOMET. */
  automatic: boolean;
  /** Venta cerrada por la plataforma sin entregar nada: el cargo por las devoluciones que provocó la entidad se llevó todo (Sprint 5.20b2, decisión 184). */
  closedByCharge: boolean;
  /** Cerrada por la plataforma sin entregar nada: lo que la entidad debía a KORUM se llevó todo (Sprint 5.20c, decisión 191). */
  closedByDebt: boolean;
  /** Lo que la liquidación descontó de las deudas de la entidad. */
  debtCollectedCents: number;
  executedAt: string | null;
  /** Un reparto bloqueado o de resultado desconocido: lo revisa KORUM con Paycomet; la entidad no tiene nada que hacer. */
  underReview: boolean;
  /** Cerrada sin las dos fotos: el siguiente paso de la entidad (EXPERIENCIA §4, `payout.executed`). */
  photosMissing: boolean;
  /** Factura de KORUM por lo que retuvo (comisión, mantenimiento y pasarela; Sprint 5.20b). `null` si no retuvo nada o aún está pendiente de emitir. */
  korumInvoice: { id: number; number: string } | null;
}

/** Un cargo a la entidad por las devoluciones que provocó en una venta (Sprint 5.20b2; decisiones 179 y 184), con su factura. */
export interface EntityChargeView {
  id: number;
  reference: string;
  initiativeId: number;
  title: string;
  walletEscrowId: string;
  createdAt: string;
  refunds: number;
  totalCents: number;
  /** Lo descontado de la liquidación de esa venta (`payoutReference`), si la hubo. */
  deductedCents: number;
  payoutReference: string | null;
  /** Lo que quedó como deuda con KORUM al nacer el cargo (lo pendiente hoy, en la lista de deudas). */
  debtCents: number;
  invoice: { id: number; number: string } | null;
}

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

export interface CampaignPayoutsView {
  ready: ReadyInitiativeView[];
  debts: DebtSummaryView;
  history: PayoutHistoryView[];
  charges: EntityChargeView[];
  /** De todos los cargos de la entidad, no solo de los de la lista: cuántos hay (lo que queda por pagar a KORUM está en `debts`). */
  chargeTotals: { count: number };
  /** Documentos del titular verificados y entidad activa: sin eso no se puede pedir nada. */
  payable: boolean;
  /** La entidad tiene su cuenta en Paycomet: el dinero solo se entrega ahí (Sprint 5.19, decisión 36). */
  organizationAccount: boolean;
  /** Titular de esa cuenta: la razón social de la entidad. */
  beneficiaryName: string;
  /** Firma única sin email general: el aviso de cada liberación no le llega a nadie más y el panel lo recuerda (decisión 151). */
  generalEmailMissing: boolean;
}

type Rows = Awaited<ReturnType<typeof loadCampaignPayoutRows>>;
type PendingRow = NonNullable<Rows['ready'][number]['payout']>;

const reference = (id: number) => `LQ-${id}`;

async function pendingView(
  db: KorumPrismaClient,
  secret: string,
  actor: SessionActor,
  organizationId: string,
  organization: Rows['organization'],
  row: PendingRow,
  initiative: Rows['ready'][number] & { entityChargeCents: number; debt: DebtCollectionInput },
  now: Date
): Promise<PendingPayoutView> {
  const splitId = organization.paycometSplitId;
  const evaluation = await evaluateDoubleCheck(db, secret, { organizationId, targetType: 'ESCROW_PAYOUT', targetId: row.id, targetDigest: payoutDigestFor(secret, row, splitId) }, row.signatures);
  const invalid = new Set(evaluation.invalid.map((entry) => entry.signatureId));
  const valid = row.signatures.filter((signature) => !invalid.has(signature.id) && evaluation.validRoles.includes(signature.signerRole as SignerRole));
  const signers = await listSigners(db, actor, organizationId);
  const requiredRoles = requiredRolesFor(evaluation.mode);
  const slots = requiredRoles.map((role): DoubleCheckSlot => {
    const signature = valid.find((entry) => entry.signerRole === role);
    const signer = signature ? signers.find((entry) => entry.userId === signature.signerUserId && entry.role === role) : undefined;
    const holder = signers.find((entry) => entry.role === role && entry.status !== 'INVITED') ?? signers.find((entry) => entry.role === role);
    return { role, holderLabel: holder?.roleLabel?.trim() || null, signedBy: signature ? { name: signer?.name ?? '', roleLabel: signer?.roleLabel ?? null, signedAt: signature.signedAt.toISOString() } : null };
  });
  const myRoles = actor.kind === 'user' && !actor.isSuperadmin ? actor.memberships.filter((membership) => membership.organizationId === organizationId).map((membership) => membership.role) : [];
  const myRole = myRoles.length === 1 && (myRoles[0] === 'DIRECTOR' || myRoles[0] === 'COSIGNER') && requiredRoles.includes(myRoles[0]) ? myRoles[0] : null;
  const iSigned = actor.kind === 'user' && valid.some((signature) => signature.signerUserId === actor.userId);
  const challenge = actor.kind === 'user' && myRole ? await openPayoutChallengeOf(db, organizationId, row.id, actor.userId, now) : null;
  const file = row.providerInvoiceFile;
  return {
    id: row.id,
    reference: reference(row.id),
    destinationType: row.destinationType,
    beneficiaryName: row.beneficiaryName,
    ibanBank: row.beneficiaryIbanBank,
    ibanLast4: row.beneficiaryIbanLast4,
    requestedBy: signers.find((entry) => entry.userId === row.requestedById)?.name ?? null,
    netPaidCents: row.netPaidCents,
    purposeConfirmed: row.purposeConfirmedAt !== null,
    requestAgain: payoutRequestAgainReason(row),
    invoice: file ? { fileId: file.id, mimeType: file.mimeType, sizeBytes: file.sizeBytes } : null,
    invoiceValid: isPayoutInvoiceValid(file, organizationId),
    stale: !payoutFiguresMatch(row, initiative),
    updatedAt: (row.updatedAt ?? row.createdAt).toISOString(),
    signed: valid.length,
    slots,
    mySlotOpen: myRole !== null && !iSigned && !evaluation.validRoles.includes(myRole),
    myChallengeExpiresAt: challenge ? challenge.expiresAt.toISOString() : null
  };
}

/**
 * Lo que impide liquidar en el panel: lo de `payoutBlockers` y, solo aquí, la suspensión, con la misma comprobación que el servidor al pedirla
 * (`findPayoutRequestBlockingSuspension`). Una campaña al 0 % nunca paga deudas (decisión 211): con la entidad o la campaña suspendidas (también solo por una
 * deuda vencida) queda parada (`EXEMPT_SUSPENDED`). Cualquier otra campaña, igual con una suspensión que no es solo por una deuda vencida (`PAYOUT_SUSPENDED`,
 * Sprint 5.20c3b, N83): ni se ofrece pedirla ni firmarla, que el servidor rechazaría, ni se anuncian su plazo ni su entrega automática, que no saldría.
 */
export type PanelPayoutBlocker = PayoutBlocker | 'EXEMPT_SUSPENDED' | 'PAYOUT_SUSPENDED';

export async function loadCampaignPayouts(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, now: Date = new Date()): Promise<CampaignPayoutsView> {
  const rows = await loadCampaignPayoutRows(db, actor, organizationId);
  const ready: ReadyInitiativeView[] = [];
  let debtRules: DebtRules | null = null;
  for (const initiative of rows.ready) {
    // Si ya hay una liquidación aprobada (se está enviando), la campaña aparece en el historial, no aquí.
    if (initiative.payout && initiative.payout.status !== 'PENDING_DOUBLE_CHECK') continue;
    // Las cifras con el cargo se leen una vez: las mismas dan el neto que se enseña y lo que impide liquidar.
    const { charge, debt, figures } = await payoutFiguresWithCharge(db, initiative, now);
    // Las reglas de la deuda que se enseñan salen de una campaña que sí la paga: la de una campaña al 0 % lleva las de por defecto (decisión 211).
    if (initiative.exemptPurposeType === null) debtRules ??= debt.rules;
    const window = payoutWindow(initiative.firstPayinAt, now);
    // Los cobros de la campaña se leen una vez: dan la fecha de la entrega automática y, abajo, lo que impide liquidar.
    const candidates = await payoutCandidates(db, initiative.id, initiative.payout?.id ?? 0, now);
    // Que falte la cuenta de la entidad en Paycomet se dice aparte (`organizationAccount`): lo resuelve KORUM, no la entidad.
    const readiness = (await payoutBlockers(db, initiative, rows.organization, { payoutId: initiative.payout?.id ?? null, now, candidates, figures })).filter((blocker) => blocker !== 'DESTINATION_ACCOUNT_MISSING');
    const held = (await findPayoutRequestBlockingSuspension(db, organizationId, initiative.id, now)) !== null;
    const blockers: PanelPayoutBlocker[] = held ? [initiative.exemptPurposeType !== null ? 'EXEMPT_SUSPENDED' : 'PAYOUT_SUSPENDED', ...readiness] : readiness;
    // Una venta que el cargo por sus devoluciones se lleva entera no entrega nada ni hay que liquidarla: la cierra la plataforma (Sprint 5.20b2, decisión 184).
    // Ni el plazo para liquidar ni la entrega automática a su cuenta le aplican, y decirlo sería falso. La liquidación que esperaba firmas tampoco se enseña: ya
    // no se puede firmar ni volver a pedir, y la plataforma la cerrará (sus firmas dejan de valer).
    // Lo mismo si lo que la entidad debe a KORUM se lo lleva todo (Sprint 5.20c, decisión 191): la cierra la plataforma, sin firmas.
    const takenByCharge = blockers.includes('CHARGE_TAKES_ALL') || blockers.includes('DEBT_TAKES_ALL');
    const pending =
      initiative.payout && !takenByCharge ? await pendingView(db, secret, actor, organizationId, rows.organization, initiative.payout, { ...initiative, entityChargeCents: charge.totalCents, debt }, now) : null;
    // Parada por la suspensión no le llega la entrega automática: anunciarla sería falso.
    const autoDeliveryAt = takenByCharge || held ? null : autoDeliveryDueAt(candidateCharges(candidates));
    ready.push({
      id: initiative.id,
      title: initiative.title,
      walletEscrowId: initiative.walletEscrowId,
      format: initiative.format,
      raisedCents: initiative.raisedCents,
      goalCents: initiative.goalCents,
      netPaidCents: figures.netPaidCents,
      korumFeeCents: figures.korumFeeSettledCents,
      selfBoostCents: figures.selfBoostCents,
      gatewayInGoalCents: figures.gatewayInGoalCents,
      surplus: figures.surplus,
      entityCharge: charge.totalCents > 0 ? { refunds: charge.refunds, ...figures.entityCharge } : null,
      debtCollection: figures.debt.stage === null ? null : { collectedCents: figures.debt.collectedCents, stage: figures.debt.stage },
      declared: declaredPurposeOf(initiative),
      blockers,
      window: window && !takenByCharge && !held ? { deadline: window.deadline.toISOString(), daysLeft: window.daysLeft } : null,
      autoDeliveryAt: autoDeliveryAt?.toISOString() ?? null,
      autoDeliveryDue: autoDeliveryIsDue(autoDeliveryAt, now),
      pending
    });
  }
  const history = rows.history.map((row): PayoutHistoryView => {
    const doneCents = row.splits.filter((split) => split.status === 'DONE').reduce((sum, split) => sum + split.amountCents, 0);
    const underReview = row.splits.some((split) => split.status === 'SENDING' || (split.status === 'FAILED' && BLOCKED_PAYOUT_SPLIT_MESSAGES.some((message) => split.errorMessage?.startsWith(message))));
    return {
      id: row.id,
      reference: reference(row.id),
      initiativeId: row.initiative.id,
      title: row.initiative.title,
      walletEscrowId: row.initiative.walletEscrowId,
      status: row.status as HistoryStatus,
      destinationType: row.destinationType,
      beneficiaryName: row.beneficiaryName,
      ibanBank: row.beneficiaryIbanBank,
      ibanLast4: row.beneficiaryIbanLast4,
      netPaidCents: row.netPaidCents,
      doneCents,
      automatic: row.autoDeliveredAt !== null,
      closedByCharge: row.closedByChargeAt !== null,
      closedByDebt: row.closedByDebtAt !== null,
      debtCollectedCents: row.debtCollectedCents,
      executedAt: row.executedAt?.toISOString() ?? null,
      underReview,
      // Una venta cerrada por el cargo o por la deuda no entregó nada: no hay un «después» que enseñar.
      photosMissing: row.closedByChargeAt === null && row.closedByDebtAt === null && row.initiative.status === 'CLOSED' && (row.initiative.beforeFileId === null || row.initiative.afterFileId === null),
      korumInvoice: row.invoices[0] ? { id: row.invoices[0].id, number: row.invoices[0].invoiceNumber } : null
    };
  });
  const charges = rows.charges.map(
    (row): EntityChargeView => ({
      id: row.id,
      reference: `CD-${row.id}`,
      initiativeId: row.initiative.id,
      title: row.initiative.title,
      walletEscrowId: row.initiative.walletEscrowId,
      createdAt: row.createdAt.toISOString(),
      refunds: row.refunds,
      totalCents: row.totalCents,
      deductedCents: row.deductedCents,
      payoutReference: row.payoutId === null ? null : reference(row.payoutId),
      debtCents: row.debtCents,
      invoice: row.invoices[0] ? { id: row.invoices[0].id, number: row.invoices[0].invoiceNumber } : null
    })
  );
  const rules = debtRules ?? (await loadDebtRules(db, organizationId));
  const governing = governingDebt(rows.debts);
  const collectionStage = governing ? debtStage(governing, now) : null;
  const governingFull = governing ? fullCollectionAt(governing) : null;
  const pendingFeeInvoices = await debtsWithPendingInvoice(db, rows.debts.filter((row) => row.origin === 'CHARGEBACK_CLAIM' && row.invoices.length === 0).map((row) => row.id));
  const debtViews = rows.debts.map((row): EntityDebtView => ({
    id: row.id,
    reference: debtReference(row.id),
    origin: row.origin,
    sourceReference: row.origin === 'REFUND_CHARGE' ? `CD-${row.entityRefundChargeId ?? 0}` : row.origin === 'CHARGEBACK_CLAIM' ? `CB-${row.chargebackCaseId ?? 0}` : debtReference(row.id),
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
    invoiced: row.origin === 'REFUND_CHARGE' || (row.origin === 'BREACH' && breachHasInvoice(row.breachKind)) || (row.origin === 'CHARGEBACK_CLAIM' && (row.chargebackCase?.claimFeeCents ?? 0) > 0 && (row.invoices.length > 0 || pendingFeeInvoices.has(row.id))),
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
    ready,
    debts: {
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
      payoutPending: rows.fundPayoutPending || rows.ready.some((initiative) => initiative.payout?.status === 'PENDING_DOUBLE_CHECK' && initiative.exemptPurposeType === null),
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
    },
    history,
    charges,
    chargeTotals: rows.chargeTotals,
    payable: rows.organization.kybStatus === 'VERIFIED' && rows.organization.archivedAt === null,
    organizationAccount: rows.organization.paycometSplitId !== null,
    beneficiaryName: rows.organization.legalName,
    generalEmailMissing: rows.organization.signatureMode === 'SINGLE' && !rows.organization.generalEmail
  };
}
