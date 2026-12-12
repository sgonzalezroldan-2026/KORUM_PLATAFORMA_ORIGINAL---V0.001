import type { Prisma } from '@/generated/prisma/client';
import { spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { parsePollOptions } from '@/core/resize/resize-rules';
import { isKeptDonation, KEPT_DONATION_WHERE } from './kept-donation';

/**
 * Cuándo un donativo de una familia es firme a efectos fiscales (Sprint 5.22a, decisión 28; validado por el promotor el 2026-12-11).
 *
 * - Una campaña con presupuesto **se consigue al cerrarse con la meta**: en su fecha, antes si la entidad la cierra con su firma, en su fecha con el Auto-Impulso,
 *   o al cerrarse la votación de un redimensionamiento con un proyecto. No al llegar a la meta: hasta el cierre un contracargo aún podría dejarla por debajo
 *   y hacerla fallar, y el donativo todavía se devolvería (art. 17 de la Ley 49/2002: irrevocable, puro y simple).
 * - Desde ese instante (`Initiative.consolidatedAt`) sus donativos tienen certificado fiscal y **cuentan en ese ejercicio** (hora de España): se reescribe
 *   `Contribution.fiscalYear` en la misma transacción, así que el Modelo 182, la recurrencia, la lista de *Mi cuenta*, el recordatorio de enero y los plazos
 *   de conservación siguen leyendo una sola columna.
 * - Si un contracargo o una devolución la reabren, `consolidatedAt` se conserva y sus certificados quedan **en suspenso** hasta que vuelva a conseguirse. Entonces se
 *   sobrescribe con el nuevo cierre, que es el que cuenta: si la primera vez cerró en su fecha y vuelve a cerrar en su fecha, el ejercicio no cambia;
 *   si la primera vez la cerró antes la entidad, o el nuevo cierre es tras una votación, puede caer en otro ejercicio (si el anterior ya se declaró, la
 *   entidad presenta una sustitutiva: la complementaria lo rechaza con `DECLARED_CHANGED`). Si al final se devuelve, el certificado pasa a «devuelto».
 * - **N36:** una donación contracargada cuya disputa gana KORUM se mantiene: vuelve a dar certificado y a entrar en el Modelo 182 (decisión del promotor del
 *   2026-12-11).
 *
 * La donación de un comercio es firme desde el pago y cuenta en el año del pago (decisión 23): no pasa por aquí.
 */

/** Estados de una campaña conseguida: pendiente de liquidar o ya liquidada. */
export const CONSOLIDATED_STATUSES = ['GOAL_REACHED', 'CLOSED'] as const;

/** Campaña conseguida y que sigue conseguida (no reabierta por un contracargo ni devuelta después). */
export const CONSOLIDATED_INITIATIVE_WHERE = { consolidatedAt: { not: null }, status: { in: [...CONSOLIDATED_STATUSES] } } satisfies Prisma.InitiativeWhereInput;

/** Cobro que se mantiene: completado y sin devolver, o contracargado con la disputa ganada (N36: vuelve a contar). */
export const KEPT_OR_WON_WHERE = {
  // En un contracargo, además, sin ninguna devolución entera pedida (`refundCause`): el cobro que ya se había devuelto y después se contracarga no es un
  // donativo aunque la disputa se gane (N131 (3), Sprint 5.22b). La gestión de Mi Hucha devuelta en sus 14 días no deja causa: esa donación sigue contando.
  OR: [{ status: 'COMPLETED', ...KEPT_DONATION_WHERE }, { status: 'CHARGEBACK', chargebackCase: { is: { outcome: 'WON' } }, refundCause: null, ...KEPT_DONATION_WHERE }]
} satisfies Prisma.ContributionWhereInput;

/** Donativo de una familia que se mantiene. */
export const KEPT_FAMILY_DONATION_WHERE = { type: 'DONATION', ...KEPT_OR_WON_WHERE } satisfies Prisma.ContributionWhereInput;

/** Donación de un comercio (modo donación, decisión 23) que se mantiene: firme desde el pago, cuenta en el año del pago y no espera a su campaña. */
export const MERCHANT_DONATION_WHERE = { type: 'SPONSORSHIP', sponsor: { is: { mode: 'DONATION' } }, ...KEPT_OR_WON_WHERE } satisfies Prisma.ContributionWhereInput;

/**
 * Donativo (de una familia o de un comercio en modo donación) con un contracargo **aún en disputa** (N131 (2), Sprint 5.22b): no entra en el Modelo 182 mientras
 * tanto, pero si KORUM gana la disputa vuelve a contar (N36) y la entidad necesitará una complementaria, así que se cuenta aparte.
 */
export const DISPUTED_DONATION_WHERE = {
  AND: [{ status: 'CHARGEBACK', chargebackCase: { is: { outcome: null } }, refundCause: null }, KEPT_DONATION_WHERE, { OR: [{ type: 'DONATION' }, { type: 'SPONSORSHIP', sponsor: { is: { mode: 'DONATION' } } }] }]
} satisfies Prisma.ContributionWhereInput;

/** Donativo de una familia que ya cuenta a efectos fiscales: se mantiene y su campaña está conseguida. */
export const CONSOLIDATED_DONATION_WHERE = { AND: [KEPT_FAMILY_DONATION_WHERE, { initiative: CONSOLIDATED_INITIATIVE_WHERE }] } satisfies Prisma.ContributionWhereInput;

/** Lo mismo para una fila ya leída (`KEPT_FAMILY_DONATION_WHERE`). */
export function isKeptFamilyDonation(row: {
  type: string;
  status: string;
  refundedCents: number;
  partialRefund?: { reason: string; amountCents: number } | null;
  chargebackCase?: { outcome: string | null } | null;
  refundCause: string | null;
}): boolean {
  if (row.type !== 'DONATION') return false;
  if (row.status === 'COMPLETED') return isKeptDonation(row);
  return row.status === 'CHARGEBACK' && isKeptDonation(row) && row.refundCause === null && row.chargebackCase?.outcome === 'WON';
}

export type CertificateState = 'AVAILABLE' | 'PENDING' | 'SUSPENDED' | 'RETURNED';

/** Campaña que se devuelve o ya se devolvió: sus donativos nunca tendrán certificado. */
export const RETURNED_CAMPAIGN_STATUSES: ReadonlySet<string> = new Set(['REFUNDING', 'REFUNDED', 'CANCELLED']);

/**
 * Situación del certificado fiscal de un donativo según su campaña: devuelto si la campaña se devuelve (aunque el lote de devoluciones aún no haya llegado a
 * ese cobro); disponible si está conseguida; en suspenso si se consiguió y un contracargo la reabrió (o espera otra decisión tras reabrirse); pendiente si
 * aún no se ha conseguido nunca.
 */
export function certificateState(initiative: { consolidatedAt: Date | null; status: string }, donatedAt?: Date): CertificateState {
  if (RETURNED_CAMPAIGN_STATUSES.has(initiative.status)) return 'RETURNED';
  if (initiative.consolidatedAt === null) return 'PENDING';
  if ((CONSOLIDATED_STATUSES as readonly string[]).includes(initiative.status)) return 'AVAILABLE';
  // Reabierta: lo que ya contaba queda en suspenso; una donación hecha después de reabrirse nunca contó, así que está pendiente (N131 (4), Sprint 5.22b).
  return donatedAt !== undefined && donatedAt.getTime() > initiative.consolidatedAt.getTime() ? 'PENDING' : 'SUSPENDED';
}

/**
 * Instante en que se consigue una campaña que cierra en su fecha: su fecha de cierre, aunque la tarea la procese después (una campaña que cierra el 31 de
 * diciembre a las 23:59 y se procesa el 1 de enero cuenta en diciembre). Si se cierra antes (la entidad, una votación), el momento en que ocurre.
 */
export const deadlineConsolidation = (closesAt: Date, now: Date): Date => (closesAt.getTime() < now.getTime() ? closesAt : now);

/**
 * Ejercicio de una donación de familia al confirmarse su cobro: el del pago (hora de España) o, si su campaña ya se consiguió (un aviso de PAYCOMET que
 * llega después del cierre de un pago que el banco confirmó a tiempo), el de la consolidación, para que cuente con el resto de la campaña (decisión 28).
 * Una campaña reabierta por un contracargo vuelve a recaudar: lo que entra cuenta en el pago hasta que el nuevo cierre lo reescribe todo.
 */
export function chargedDonationFiscalYear(initiative: { consolidatedAt: Date | null; status: string }, chargedAt: Date): number {
  const consolidated = initiative.consolidatedAt !== null && (CONSOLIDATED_STATUSES as readonly string[]).includes(initiative.status);
  return spanishFiscalYear(consolidated && initiative.consolidatedAt ? initiative.consolidatedAt : chargedAt);
}

/** Lo que el certificado lee de la campaña para decir el destino del donativo: su título y, tras una votación aprobada, el proyecto votado. */
export interface DestinationInitiative {
  title: string;
  resizePoll: { status: string; winningOptionIndex: number | null; optionsJson: unknown } | null;
}

/** El proyecto votado de una campaña redimensionada (L-114), o `null` si no hubo votación aprobada. */
export function votedProject(initiative: DestinationInitiative): string | null {
  const poll = initiative.resizePoll;
  if (!poll || poll.status !== 'CLOSED_APPROVED' || poll.winningOptionIndex === null) return null;
  return parsePollOptions(poll.optionsJson)[poll.winningOptionIndex] ?? null;
}

/** Destino que dice el certificado (art. 24 de la Ley 49/2002): el proyecto final, también tras una votación. */
export function certificateDestination(initiative: DestinationInitiative): string {
  const project = votedProject(initiative);
  return project ? `${initiative.title} · ${project}` : initiative.title;
}

/** Selección de Prisma que necesitan `certificateState` y `certificateDestination`. */
export const CERTIFICATE_INITIATIVE_SELECT = {
  title: true,
  status: true,
  consolidatedAt: true,
  resizePoll: { select: { status: true, winningOptionIndex: true, optionsJson: true } }
} as const satisfies Prisma.InitiativeSelect;
