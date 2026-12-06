import { evaluateDoubleCheck, requiredRolesFor, type SignerRole } from '@/core/security/double-check-evaluation';
import { activityFundTargetDigest } from '@/core/security/signature-hash';
import { autoDeliveryDueAt, autoDeliveryIsDue } from '@/core/payouts/auto-delivery-rules';
import { planFundPayout } from '@/core/sponsors/activity-fund-rules';
import type { SponsorLevel } from '@/core/sponsors/sponsorship-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadActivityFundRows, openFundChallengeOf } from '@/repositories/activity-fund.repository';
import { listSigners } from '@/repositories/organization.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { fundDebtCollection } from '@/services/debts/entity-debts';
import type { DoubleCheckSlot } from './approvals-data';

/**
 * El Fondo de actividades de la entidad (Sprint 4.2f) preparado para la vista: importes en céntimos y fechas en ISO. Las firmas de la liquidación
 * pendiente se comprueban **en el servidor** (huella, cargo vigente, personas distintas), igual que al aprobar: el panel no se fía de que exista una fila.
 */

export type FundPayoutStatus = 'PENDING_DOUBLE_CHECK' | 'APPROVED' | 'PROCESSING' | 'EXECUTED' | 'FAILED' | 'CANCELLED';

export interface FundPayoutView {
  id: number;
  reference: string;
  /** Todo lo que sale del Fondo. */
  amountCents: number;
  /** De eso, lo que se descuenta para las deudas de la entidad con KORUM (Sprint 5.20c2b), y lo que recibe la entidad. */
  debtCollectedCents: number;
  netCents: number;
  /** La deuda se lo llevó todo: la plataforma la cerró sin firmas y no salió dinero hacia la entidad. */
  closedByDebt: boolean;
  /** El destino que escribió la entidad. Vacío en una entrega automática, que no lo lleva. */
  purpose: string | null;
  /** Entrega automática (Sprint 5.19a2, decisión 148): la ordenó la plataforma, sin firmas ni destino escrito, a cinco días del final del plazo de PAYCOMET. */
  automatic: boolean;
  status: FundPayoutStatus;
  cancelReason: (typeof CANCEL_REASONS)[number] | null;
  /** Quién la pidió; vacío en una entrega automática. */
  requestedBy: string;
  createdAt: string;
  executedAt: string | null;
  /** Lo ya enviado a la cuenta de la entidad (repartos hechos, sin lo que se quedó para la deuda). */
  doneCents: number;
  splits: Array<{ sponsor: string; level: SponsorLevel; amountCents: number; done: boolean }>;
}

export interface ActivityFundView {
  /** Lo que hoy se puede liquidar (cobros dentro de su ventana de 90 días), sin lo que ya está en una liquidación pendiente. */
  availableCents: number;
  /** Fecha límite del primer cobro: antes de ella hay que firmar y enviar la liquidación. */
  deadline: string | null;
  /** Día en que, si nadie lo ha liquidado, la plataforma entrega sola todo lo disponible (cinco días antes de esa fecha límite). */
  autoDeliveryAt: string | null;
  /** Ese día ya ha llegado y el dinero sigue en el Fondo: algo impide la entrega (la consola lo ve como alerta) y saldrá cuando se resuelva. */
  autoDeliveryDue: boolean;
  /** Dinero del Fondo que ya no se puede repartir (ventana vencida): lo resuelve KORUM con Paycomet. */
  stuckCents: number;
  /** La entidad puede cobrar: documentos del titular verificados y cuenta destino en Paycomet. */
  payable: boolean;
  /**
   * Lo que descontaría hoy para las deudas de la entidad con KORUM una liquidación de lo disponible (Sprint 5.20c2b), y lo que recibiría la entidad; `null` si
   * no debe nada o no hay nada disponible. Con `netCents` a 0, al pedirla la plataforma la cierra sin firmas y no hacen falta documentos ni cuenta.
   */
  debt: { collectedCents: number; netCents: number } | null;
  /** `level`: la categoría, solo de un comercio del modo publicidad; uno que donó no tiene categoría (Sprint 5.16a, Regla 03 §2; N72). */
  deposits: Array<{ id: number; sponsor: string; level: SponsorLevel | null; amountCents: number; createdAt: string; chargedAt: string; origin: string }>;
  pending: (FundPayoutView & { signed: number; slots: DoubleCheckSlot[]; mySlotOpen: boolean; myChallengeExpiresAt: string | null }) | null;
  history: FundPayoutView[];
}

const CANCEL_REASONS = ['WITHDRAWN', 'FUND_CHANGED', 'WINDOW_EXPIRED', 'AUTO_DELIVERY', 'DEBT_CHANGED'] as const;
const cancelReasonOf = (reason: string | null): FundPayoutView['cancelReason'] => ((CANCEL_REASONS as readonly string[]).includes(reason ?? '') ? (reason as FundPayoutView['cancelReason']) : null);

type Rows = Awaited<ReturnType<typeof loadActivityFundRows>>;
type PayoutRow = NonNullable<Rows['pending']> | Rows['history'][number];

function payoutView(row: PayoutRow): FundPayoutView {
  return {
    id: row.id,
    reference: `FA-${row.id}`,
    amountCents: row.amountCents,
    debtCollectedCents: row.debtCollectedCents,
    netCents: row.amountCents - row.debtCollectedCents,
    closedByDebt: row.closedByDebtAt !== null,
    purpose: row.purpose,
    automatic: row.autoDeliveredAt !== null,
    status: row.status,
    cancelReason: cancelReasonOf(row.cancelReason),
    requestedBy: row.requestedBy?.name ?? '',
    createdAt: row.createdAt.toISOString(),
    executedAt: row.executedAt?.toISOString() ?? null,
    doneCents: row.splits.filter((split) => split.status === 'DONE').reduce((sum, split) => sum + split.amountCents - split.debtCents, 0),
    splits: row.splits.map((split) => ({ sponsor: split.sponsor.name, level: split.sponsor.categoryLevel as SponsorLevel, amountCents: split.amountCents, done: split.status === 'DONE' }))
  };
}

export async function loadActivityFund(db: KorumPrismaClient, secret: string, actor: SessionActor, organizationId: string, now: Date = new Date()): Promise<ActivityFundView> {
  const rows = await loadActivityFundRows(db, actor, organizationId);
  const plan = planFundPayout(rows.balances, now);
  const autoDeliveryAt = autoDeliveryDueAt(plan.splits.map((split) => ({ chargedAt: split.chargedAt, availableCents: split.amountCents })));
  const pendingCents = rows.pending?.amountCents ?? 0;

  let pending: ActivityFundView['pending'] = null;
  if (rows.pending) {
    const signers = await listSigners(db, actor, organizationId);
    // La huella se calcula con los repartos tal como se fijaron, igual que al firmar.
    const context = { organizationId, targetType: 'ACTIVITY_FUND_PAYOUT' as const, targetId: rows.pending.id, targetDigest: activityFundTargetDigest(secret, { ...rows.pending, organizationId }, rows.organization.paycometSplitId) };
    const evaluation = await evaluateDoubleCheck(db, secret, context, rows.pending.signatures);
    const invalid = new Set(evaluation.invalid.map((entry) => entry.signatureId));
    const valid = rows.pending.signatures.filter((signature) => !invalid.has(signature.id) && evaluation.validRoles.includes(signature.signerRole as SignerRole));
    const requiredRoles = requiredRolesFor(evaluation.mode);
    const slots = requiredRoles.map((role): DoubleCheckSlot => {
      const signature = valid.find((entry) => entry.signerRole === role);
      const signer = signature ? signers.find((entry) => entry.userId === signature.signerUserId && entry.role === role) : undefined;
      const holder = signers.find((entry) => entry.role === role && entry.status !== 'INVITED') ?? signers.find((entry) => entry.role === role);
      return { role, holderLabel: holder?.roleLabel?.trim() || null, signedBy: signature ? { name: signer?.name ?? '', roleLabel: signer?.roleLabel ?? null, signedAt: signature.signedAt.toISOString() } : null };
    });
    const myRoles = actor.kind === 'user' && !actor.isSuperadmin ? actor.memberships.filter((membership) => membership.organizationId === organizationId).map((membership) => membership.role) : [];
    const myRole = myRoles.length === 1 && (myRoles[0] === 'DIRECTOR' || myRoles[0] === 'COSIGNER') ? myRoles[0] : null;
    const iSigned = actor.kind === 'user' && valid.some((signature) => signature.signerUserId === actor.userId);
    const challenge = actor.kind === 'user' && myRole ? await openFundChallengeOf(db, organizationId, rows.pending.id, actor.userId, now) : null;
    pending = {
      ...payoutView(rows.pending),
      signed: valid.length,
      slots,
      // La que la deuda se lleva entera no se firma (la cierra la plataforma, `lockTarget`): no se ofrece el enlace.
      mySlotOpen: rows.pending.closedByDebtAt === null && myRole !== null && requiredRoles.includes(myRole) && !iSigned && !evaluation.validRoles.includes(myRole),
      myChallengeExpiresAt: challenge ? challenge.expiresAt.toISOString() : null
    };
  }

  const availableCents = Math.max(0, plan.amountCents - pendingCents);
  // Lo que se descontaría hoy: el mismo cálculo que al pedirla (sin bloquear nada; al pedirla y al aprobarla se vuelve a hacer).
  const collection = availableCents > 0 && !rows.pending ? await fundDebtCollection(db, organizationId, availableCents, now) : null;
  const debt = collection && collection.collectedCents > 0 ? { collectedCents: collection.collectedCents, netCents: availableCents - collection.collectedCents } : null;

  return {
    availableCents,
    deadline: plan.deadline?.toISOString() ?? null,
    autoDeliveryAt: autoDeliveryAt?.toISOString() ?? null,
    autoDeliveryDue: autoDeliveryIsDue(autoDeliveryAt, now),
    stuckCents: plan.stuckCents,
    payable: rows.organization.kybStatus === 'VERIFIED' && rows.organization.paycometSplitId !== null,
    debt,
    deposits: rows.deposits.map((deposit) => ({
      id: deposit.id,
      sponsor: deposit.sponsor.name,
      level: deposit.sponsor.mode === 'ADVERTISING' ? (deposit.sponsor.categoryLevel as SponsorLevel) : null,
      amountCents: deposit.amountCents,
      createdAt: deposit.createdAt.toISOString(),
      chargedAt: deposit.contribution.createdAt.toISOString(),
      origin: deposit.contribution.initiative.title
    })),
    pending,
    history: rows.history.map(payoutView)
  };
}
