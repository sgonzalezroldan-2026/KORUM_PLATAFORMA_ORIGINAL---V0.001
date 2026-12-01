import { z } from 'zod';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationIsUnsafe, explanationLength, explanationSchema, normalizeExplanation } from './chargeback-review-rules';

/**
 * Devoluciones parciales retenidas: revisión en la consola (Sprint 5.19c, N27, decisión 156). Funciones puras: qué puede hacer el Super-Admin con cada una.
 *
 * Una devolución parcial (lo no gastado de unos vales o la gestión de Mi Hucha) queda retenida (`ON_HOLD`) cuando a su cobro le llega un contracargo o una
 * devolución por otro importe (el aviso de PAYCOMET no se asienta y queda pendiente) o cuando la gestión de Mi Hucha ya no cabe en lo que la liquidación dejó del
 * cobro (`PLEDGE_FEE_AFTER_SPLIT`). Tras revisarlo con PAYCOMET:
 *
 * - **Liberarla:** vuelve a pendiente y la tarea de devoluciones la envía, una sola vez. Solo si no queda ningún aviso pendiente (ni en curso) de ese cobro: con un
 *   contracargo pendiente, enviarla devolvería dos veces el mismo dinero a la misma persona. La de Mi Hucha, además, solo si aún cabe en lo que queda del cobro.
 * - **Anularla:** solo con un aviso de PAYCOMET que asentar (un contracargo o una devolución del cobro entero): quien pagó ya recuperó su dinero por el banco o por
 *   PAYCOMET. Su contra-asiento devuelve a la campaña lo que salió y, en la misma transacción, se asientan esos avisos por el camino de siempre. Sin aviso no se anula:
 *   lo no gastado acabaría en la liquidación de la entidad, o la gestión de Mi Hucha en los ingresos de KORUM, y la persona perdería su devolución. Una de vales de
 *   una venta ya liquidada no se anula aquí: su dinero volvería a una campaña cerrada; ni la de un cobro cuyo resto ya se aprobó devolver (Mi Hucha en una campaña
 *   fallida): el aviso de PAYCOMET deshace el cobro entero desde las devoluciones pendientes y la gestión quedaría contada dos veces.
 * - **Nada que hacer aquí** (N38, Sprint 6.1b): la que ya se devolvió (el banco pudo retirar el cobro entero), la que se estaba enviando sin respuesta (se resuelve
 *   antes en su alerta de devolución atascada), la de un aviso por otro importe (no se puede asentar) y la de Mi Hucha que ya no cabe en el cobro. Se ven, con su motivo.
 */

export const PARTIAL_REFUND_REVIEW_OUTCOMES = ['RELEASED', 'CANCELLED'] as const;
export type PartialRefundReviewOutcome = (typeof PARTIAL_REFUND_REVIEW_OUTCOMES)[number];

/** Por qué no se puede hacer nada desde la consola con una devolución retenida (o con una de las dos salidas). */
export type HeldRefundBlock = 'ALREADY_REFUNDED' | 'SENDING_UNKNOWN' | 'NOTICE_UNMATCHED' | 'SETTLED_SALE' | 'NOTICE_PENDING' | 'NO_NOTICE' | 'CHARGE_ALREADY_SPLIT' | 'REST_REFUND_PENDING' | 'NOTICE_IN_FLIGHT';

/** Motivo de la devolución de la gestión de un cobro de Mi Hucha (`PartialRefund.reason`, Sprint 5.15): la única definición (también `PLEDGE_FEE_REFUND_REASON`). */
export const PLEDGE_FEE_REASON = 'PLEDGE_FEE_WITHDRAWAL';

export interface HeldRefundState {
  status: 'PENDING' | 'ON_HOLD' | 'REFUNDED' | 'CANCELLED';
  escrowCents: number;
  /** Reserva de envío a PAYCOMET sin respuesta: puede haber salido ya. */
  sending: boolean;
  /** La campaña ya tiene su liquidación aprobada o enviada. */
  settled: boolean;
  /** El cobro sigue `COMPLETED`: con el resto ya aprobado para devolver (`REFUND_PENDING`, Mi Hucha en una campaña fallida) anular descuadraría `REFUNDS_PAYABLE`. */
  completed: boolean;
  /** Avisos de PAYCOMET de ese cobro (contracargo o devolución) que no se pudieron asentar: los que se asientan al anular. */
  pendingNotices: number;
  /** Avisos de ese cobro que otra entrega está procesando ahora mismo: se espera a que terminen (unos minutos). */
  inFlightNotices: number;
  /** De esos, los que no son por el cobro entero en euros: no se pueden asentar por el camino de siempre. */
  unmatchedNotices: number;
  /** Si lo que se iba a devolver aún cabe en lo que las liquidaciones dejaron del cobro (solo cuenta en la gestión de Mi Hucha; en vales, siempre). */
  fitsCharge: boolean;
}

export interface HeldRefundActions {
  outcomes: PartialRefundReviewOutcome[];
  /** Si falta alguna de las dos, por qué. */
  blocks: Partial<Record<PartialRefundReviewOutcome, HeldRefundBlock>>;
  /** Si no se puede hacer nada, por qué. */
  none: HeldRefundBlock | null;
}

export function heldRefundActions(state: HeldRefundState): HeldRefundActions {
  if (state.status === 'REFUNDED') return { outcomes: [], blocks: {}, none: 'ALREADY_REFUNDED' };
  if (state.status !== 'ON_HOLD') return { outcomes: [], blocks: {}, none: null };
  if (state.sending) return { outcomes: [], blocks: {}, none: 'SENDING_UNKNOWN' };
  if (state.unmatchedNotices > 0) return { outcomes: [], blocks: {}, none: 'NOTICE_UNMATCHED' };
  // Un aviso en curso puede ser un contracargo: ni liberar (devolvería dos veces) ni anular sin él. En unos minutos se asienta o queda pendiente.
  if (state.inFlightNotices > 0) return { outcomes: [], blocks: {}, none: 'NOTICE_IN_FLIGHT' };
  const blocks: Partial<Record<PartialRefundReviewOutcome, HeldRefundBlock>> = {};
  if (state.pendingNotices > 0) blocks.RELEASED = 'NOTICE_PENDING';
  else if (!state.fitsCharge) blocks.RELEASED = 'CHARGE_ALREADY_SPLIT';
  if (state.pendingNotices === 0) blocks.CANCELLED = 'NO_NOTICE';
  else if (!state.completed) blocks.CANCELLED = 'REST_REFUND_PENDING';
  else if (state.settled && state.escrowCents > 0) blocks.CANCELLED = 'SETTLED_SALE';
  const outcomes = PARTIAL_REFUND_REVIEW_OUTCOMES.filter((outcome) => blocks[outcome] === undefined);
  // Sin salida, el motivo que explica el caso: sin aviso, el de liberar (no cabe); con aviso, el de anular (la venta liquidada).
  return { outcomes, blocks, none: outcomes.length === 0 ? (state.pendingNotices === 0 ? (blocks.RELEASED ?? null) : (blocks.CANCELLED ?? null)) : null };
}

/**
 * ¿Hace esperar a la liquidación una devolución retenida? La de vales (sale de la hucha de la campaña) que la consola puede resolver: anularla devuelve dinero a la
 * campaña; y cualquiera con un aviso del cobro entero que asentar: el aviso saca ese cobro de la campaña. La que no tiene salida aquí no la hace esperar: lo retenido ya no se reparte (`payoutCandidates` lo descuenta del cobro) y esperar dejaría a la entidad sin
 * su dinero. (Una de vales aún pendiente de enviar también hace esperar: ver `heldRefundHoldsPayout`.)
 */
export function heldRefundBlocksPayout(state: HeldRefundState): boolean {
  const { outcomes } = heldRefundActions(state);
  // También la gestión de Mi Hucha con un contracargo del cobro entero que asentar (auditoría financiera del 5.19c): sin esperar, la donación que el banco ya retiró
  // se repartiría a la entidad y después habría que reclamársela.
  return outcomes.includes('CANCELLED') || (state.escrowCents > 0 && outcomes.length > 0);
}

/** La nota interna del Super-Admin: queda en la auditoría de KORUM. Mismos límites y la misma limpieza que la explicación de un contracargo. */
export const REVIEW_NOTE_MIN = CHARGEBACK_EXPLANATION_MIN;
export const REVIEW_NOTE_MAX = CHARGEBACK_EXPLANATION_MAX;
export const reviewNoteIsUnsafe = explanationIsUnsafe;
export const normalizeReviewNote = normalizeExplanation;
export const reviewNoteLength = explanationLength;

export const partialRefundReviewSchema = z
  .object({
    outcome: z.enum(PARTIAL_REFUND_REVIEW_OUTCOMES),
    note: explanationSchema
  })
  .strict();
export type PartialRefundReview = z.infer<typeof partialRefundReviewSchema>;

/** Clave de la alerta que abre una devolución retenida (la misma desde el Sprint 5.14c). */
export const HELD_REFUND_ALERT_PREFIX = 'PARTIAL_REFUND_HELD:';
export const heldRefundAlertKey = (contributionId: number): string => `${HELD_REFUND_ALERT_PREFIX}${contributionId}`;
const HELD_ALERT_KEY = /^PARTIAL_REFUND_HELD:(\d{1,10})$/;
/** El cobro de una alerta de devolución retenida, o `null` si la clave no es de ese tipo. */
export function heldRefundOfAlert(dedupeKey: string): number | null {
  const match = HELD_ALERT_KEY.exec(dedupeKey);
  return match ? Number(match[1]) : null;
}
