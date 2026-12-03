import { autoDeliveryDueAt, autoDeliveryIsDue, candidateCharges } from '@/core/payouts/auto-delivery-rules';
import { isPayoutInvoiceValid, payoutFigures, payoutFiguresMatch, payoutRequestAgainReason, payoutWindow, type PayoutRequestAgainReason } from '@/core/payouts/campaign-payout-rules';
import { declaredPurposeOf, type DeclaredPurpose } from '@/core/studio/exempt-review-rules';
import { evaluateDoubleCheck, requiredRolesFor, type SignerRole } from '@/core/security/double-check-evaluation';
import { payoutDigestFor } from '@/core/security/signature-hash';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadCampaignPayoutRows, openPayoutChallengeOf } from '@/repositories/campaign-payout.repository';
import { listSigners } from '@/repositories/organization.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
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
  korumFeeCents: number;
  gatewayInGoalCents: number;
  /** Reserva adicional del proyecto (Sprint 5.17b): lo recaudado de más, su comisión (ya dentro de `korumFeeCents`) y el coste real de su pasarela. */
  surplus: { surplusCents: number; surplusFeeCents: number; surplusGatewayCents: number; surplusNetCents: number };
  /** Campaña al 0 %: el destino que declaró al publicarse y a quién se pagará, a la vista de quien pide y de quien firma (decisión 143). */
  declared: DeclaredPurpose | null;
  blockers: PayoutBlocker[];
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
  executedAt: string | null;
  /** Un reparto bloqueado o de resultado desconocido: lo revisa KORUM con Paycomet; la entidad no tiene nada que hacer. */
  underReview: boolean;
  /** Cerrada sin las dos fotos: el siguiente paso de la entidad (EXPERIENCIA §4, `payout.executed`). */
  photosMissing: boolean;
  /** Factura de KORUM por lo que retuvo (comisión, mantenimiento y pasarela; Sprint 5.20b). `null` si no retuvo nada o aún está pendiente de emitir. */
  korumInvoice: { id: number; number: string } | null;
}

export interface CampaignPayoutsView {
  ready: ReadyInitiativeView[];
  history: PayoutHistoryView[];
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

async function pendingView(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, organization: Rows['organization'], row: PendingRow, initiative: Rows['ready'][number], now: Date): Promise<PendingPayoutView> {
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

export async function loadCampaignPayouts(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, now: Date = new Date()): Promise<CampaignPayoutsView> {
  const rows = await loadCampaignPayoutRows(db, actor, organizationId);
  const ready: ReadyInitiativeView[] = [];
  for (const initiative of rows.ready) {
    const figures = payoutFigures(initiative);
    const pending = initiative.payout && initiative.payout.status === 'PENDING_DOUBLE_CHECK' ? await pendingView(db, secret, actor, organizationId, rows.organization, initiative.payout, initiative, now) : null;
    // Si ya hay una liquidación aprobada (se está enviando), la campaña aparece en el historial, no aquí.
    if (initiative.payout && !pending) continue;
    const window = payoutWindow(initiative.firstPayinAt, now);
    // Los cobros de la campaña se leen una vez: dan la fecha de la entrega automática y, abajo, lo que impide liquidar.
    const candidates = await payoutCandidates(db, initiative.id, initiative.payout?.id ?? 0, now);
    const autoDeliveryAt = autoDeliveryDueAt(candidateCharges(candidates));
    ready.push({
      id: initiative.id,
      title: initiative.title,
      walletEscrowId: initiative.walletEscrowId,
      format: initiative.format,
      raisedCents: initiative.raisedCents,
      goalCents: initiative.goalCents,
      netPaidCents: figures.netPaidCents,
      korumFeeCents: figures.korumFeeSettledCents,
      gatewayInGoalCents: figures.gatewayInGoalCents,
      surplus: figures.surplus,
      declared: declaredPurposeOf(initiative),
      // Que falte la cuenta de la entidad en Paycomet se dice aparte (`organizationAccount`): lo resuelve KORUM, no la entidad.
      blockers: (await payoutBlockers(db, initiative, rows.organization, { payoutId: initiative.payout?.id ?? null, now, candidates })).filter((blocker) => blocker !== 'DESTINATION_ACCOUNT_MISSING'),
      window: window ? { deadline: window.deadline.toISOString(), daysLeft: window.daysLeft } : null,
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
      executedAt: row.executedAt?.toISOString() ?? null,
      underReview,
      photosMissing: row.initiative.status === 'CLOSED' && (row.initiative.beforeFileId === null || row.initiative.afterFileId === null),
      korumInvoice: row.invoices[0] ? { id: row.invoices[0].id, number: row.invoices[0].invoiceNumber } : null
    };
  });
  return {
    ready,
    history,
    payable: rows.organization.kybStatus === 'VERIFIED' && rows.organization.archivedAt === null,
    organizationAccount: rows.organization.paycometSplitId !== null,
    beneficiaryName: rows.organization.legalName,
    generalEmailMissing: rows.organization.signatureMode === 'SINGLE' && !rows.organization.generalEmail
  };
}
