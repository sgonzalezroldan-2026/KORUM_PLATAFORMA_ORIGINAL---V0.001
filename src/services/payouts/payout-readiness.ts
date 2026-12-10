import { planPayoutSplits, type SplitCandidate } from '@/core/finance/campaign-window';
import type { CampaignPayoutRejection, PayoutFigures } from '@/core/payouts/campaign-payout-rules';
import type { Db } from '@/lib/db';
import { payoutCandidates } from '@/services/payments/payout-candidates';
import { openRefundWindowUntil } from '@/services/ticketing/reschedule-window';
import { payoutFiguresWithCharge, type ChargeableInitiative } from '@/services/payments/entity-charge';
import { heldRefundHoldsPayout } from '@/services/payments/held-refund-state';

/**
 * ¿Se puede pedir ya la liquidación de esta campaña? (Sprint 4.4a). Lo comparten la petición (que lo vuelve a comprobar con la fila bloqueada) y el panel
 * (que enseña qué falta antes de pedirla, con su enlace). Las mismas condiciones que exige `approvePayout` al mover el dinero, para no pedir dos firmas en
 * balde.
 */

export type PayoutBlocker = Extract<CampaignPayoutRejection, 'NOT_READY' | 'SPONSORS_PENDING' | 'KYB_NOT_VERIFIED' | 'DESTINATION_ACCOUNT_MISSING' | 'NOTHING_TO_PAY' | 'CHARGE_TAKES_ALL' | 'DEBT_TAKES_ALL' | 'WINDOW_EXPIRED' | 'REFUND_WINDOW_OPEN' | 'REFUND_UNDER_REVIEW'>;

export type ReadinessInitiative = ChargeableInitiative & { status: string };

export interface ReadinessOrganization {
  kybStatus: string;
  archivedAt: Date | null;
  paycometSplitId: string | null;
}

/**
 * Lo que impide hoy liquidar, en el orden en que la entidad lo resuelve. El dinero va siempre a la cuenta de la entidad en Paycomet (Sprint 5.19): sin ella no
 * hay adónde enviarlo. `payoutId` excluye los repartos de la propia liquidación al medir cuánto queda de cada cobro; `candidates`, si llegan, son los de esa misma liquidación;
 * `figures`, si llegan, son las cifras con el cargo que ya enseña quien llama (el panel), para que las cifras y lo que impide liquidar salgan de la misma lectura.
 */
export async function payoutBlockers(
  tx: Db,
  initiative: ReadinessInitiative,
  organization: ReadinessOrganization,
  options: { payoutId: number | null; now: Date; candidates?: readonly SplitCandidate[]; figures?: PayoutFigures }
): Promise<PayoutBlocker[]> {
  const blockers: PayoutBlocker[] = [];
  if (initiative.status !== 'GOAL_REACHED') return ['NOT_READY'];
  // Un cambio de fecha (Sprint 5.13) o una compra de vales (Sprint 5.14c) deja 14 días para pedir la devolución: liquidar antes la haría imposible.
  if (await openRefundWindowUntil(tx, initiative.id, options.now)) blockers.push('REFUND_WINDOW_OPEN');
  // Lo no gastado de unos vales aún sin devolver o retenido con salida en la consola (Sprint 5.19c): liquidar antes lo dejaría en una venta ya cerrada.
  if (await heldRefundHoldsPayout(tx, initiative.id, options.now)) blockers.push('REFUND_UNDER_REVIEW');
  // Un comercio cobrado sin revisar aún se puede rechazar y devolver: liquidar antes lo impediría (heredado del 3.5).
  const unreviewed = await tx.sponsor.count({ where: { initiativeId: initiative.id, status: 'PENDING', paidAt: { not: null }, contribution: { status: 'COMPLETED' } } });
  if (unreviewed > 0) blockers.push('SPONSORS_PENDING');
  // El neto ya descuenta lo que la entidad paga por las devoluciones que provocó (Sprint 5.20b2, decisión 179) y lo que debe a KORUM (Sprint 5.20c, decisión 191).
  const figures = options.figures ?? (await payoutFiguresWithCharge(tx, initiative, options.now)).figures;
  const { netPaidCents } = figures;
  // Si ese cargo se lo lleva todo, la venta la cierra la plataforma sola (decisión 184): no hace falta la cuenta ni los documentos, porque no sale dinero.
  if (netPaidCents === 0 && figures.debt.collectedCents === 0 && figures.entityCharge.totalCents > 0) {
    blockers.push('CHARGE_TAKES_ALL');
    return blockers;
  }
  // Y lo mismo si es la deuda de la entidad con KORUM la que se lleva lo que queda (decisión 191).
  if (netPaidCents === 0 && figures.debt.collectedCents > 0) {
    blockers.push('DEBT_TAKES_ALL');
    return blockers;
  }
  if (organization.kybStatus !== 'VERIFIED' || organization.archivedAt) blockers.push('KYB_NOT_VERIFIED');
  if (!organization.paycometSplitId) blockers.push('DESTINATION_ACCOUNT_MISSING');
  if (netPaidCents <= 0) {
    blockers.push('NOTHING_TO_PAY');
    return blockers;
  }
  // Quien ya leyó los cobros de la campaña (el panel, para la fecha de la entrega automática) los pasa y no se leen otra vez.
  const candidates = options.candidates ?? (await payoutCandidates(tx, initiative.id, options.payoutId ?? 0));
  try {
    planPayoutSplits(candidates, netPaidCents, options.now);
  } catch {
    // Los cobros que quedan dentro de los 90 días de Paycomet no alcanzan para el neto: lo resuelve KORUM con Paycomet (alerta del Super-Admin).
    blockers.push('WINDOW_EXPIRED');
  }
  return blockers;
}

export const READINESS_INITIATIVE_SELECT = {
  id: true,
  organizationId: true,
  status: true,
  format: true,
  title: true,
  walletEscrowId: true,
  raisedCents: true,
  goalCents: true,
  bracketFeeCents: true,
  // La bonificación del Auto-Impulso rebaja la comisión que retiene KORUM (Sprint 5.21, decisión 81).
  selfBoostCents: true,
  maintFeeCents: true,
  gatewayFeeCents: true,
  absorbsGatewayCostByKorum: true,
  gatewayVatOnTop: true,
  // La reserva adicional del proyecto lleva su comisión y su pasarela (Sprint 5.17b).
  bracketRateAppliedBps: true,
  overGoalCents: true,
  overGoalGatewayCents: true,
  firstPayinAt: true,
  // Una campaña al 0 % con su destino declarado no paga deudas de la entidad (Sprint 5.20c3, decisión 211).
  exemptPurposeType: true
} as const;
