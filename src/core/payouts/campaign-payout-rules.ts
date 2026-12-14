import { z } from 'zod';
import { SPLIT_WINDOW_DAYS } from '@/core/finance/campaign-window';
import { debtCollection, DEFAULT_DEBT_RULES, type DebtCollection, type DebtRules, type OutstandingDebt } from '@/core/finance/entity-debt-rules';
import { settleEntityCharge } from '@/core/finance/entity-refund-charge';
import { surplusFigures, type SurplusFigures, type SurplusInput } from '@/core/finance/over-goal';

/**
 * Reglas puras de la liquidación de una campaña conseguida (Sprint 4.4a, skill de pagos §8): qué se paga y con qué se pide. Sin base de datos.
 *
 * - **Cifras:** a la entidad va lo recaudado menos la comisión de KORUM (tramo + mantenimiento) y la pasarela incluida en la meta, y de la reserva adicional
 *   del proyecto (lo recaudado de más, Sprint 5.17b) su comisión y su pasarela. Es la misma cuenta que comprueba `approvePayout` en la transacción que mueve
 *   el dinero.
 * - **Cargo a la entidad (Sprint 5.20b2, decisión 179):** en un evento o una venta de vales, lo que la entidad paga por las devoluciones que provocó se descuenta
 *   de lo que queda; si no alcanza, el resto es deuda suya y la venta no entrega nada (la cierra la plataforma, decisión 184). Lo pasa siempre quien llama
 *   (`entityChargeFor`, 0 en una campaña con presupuesto): obligatorio, para que ninguna cuenta del neto se olvide de él.
 * - **Deudas de la entidad (Sprint 5.20c, decisión 191):** de lo que queda tras el cargo se descuenta lo que la entidad debe a KORUM, con los umbrales del
 *   motor de reglas (`debtCollection`). Si se lo lleva todo, la plataforma cierra la liquidación sola. También es obligatorio: quien no tenga deudas que mirar
 *   (el BI) pasa `NO_DEBT` a propósito.
 * - **Destino (Sprint 5.19, decisión 36):** solo la cuenta verificada de la entidad. El pago directo a un proveedor queda aplazado: ya no se puede pedir.
 * - **Justificante (decisión 149):** adjuntar la factura, la proforma, el albarán o lo que la entidad tenga es **opcional**, por transparencia; nunca impide
 *   liquidar. Lo que sí es obligatorio es la casilla de quien la pide: el dinero se destina a lo que describe la campaña.
 */

const DAY_MS = 86_400_000;

export type CampaignPayoutRejection =
  | 'INVALID_INPUT'
  /** Falta la casilla de quien pide la liquidación: el dinero se destina a lo que describe la campaña (decisión 149). */
  | 'PURPOSE_NOT_CONFIRMED'
  | 'NOT_FOUND'
  | 'NOT_READY'
  | 'SPONSORS_PENDING'
  | 'KYB_NOT_VERIFIED'
  | 'DESTINATION_ACCOUNT_MISSING'
  | 'INVOICE_INVALID'
  | 'NOTHING_TO_PAY'
  /** El cargo por las devoluciones que provocó la entidad se lleva todo lo que queda (Sprint 5.20b2, decisión 184): la plataforma cierra la venta sola. */
  | 'CHARGE_TAKES_ALL'
  /** Lo que la entidad debe a KORUM se lleva todo lo que queda (Sprint 5.20c, decisión 191): la plataforma cierra la liquidación sola, sin firmas. */
  | 'DEBT_TAKES_ALL'
  | 'WINDOW_EXPIRED'
  | 'REFUND_WINDOW_OPEN'
  /** Una devolución parcial de un cobro de la campaña está retenida y la revisa el Super-Admin (Sprint 5.19c): hasta que la resuelva no se liquida. */
  | 'REFUND_UNDER_REVIEW'
  | 'WRONG_STATUS'
  | 'RATE_LIMITED';

export class CampaignPayoutError extends Error {
  readonly reason: CampaignPayoutRejection;

  constructor(reason: CampaignPayoutRejection) {
    super(`La liquidación no se puede pedir: ${reason}.`);
    this.name = 'CampaignPayoutError';
    this.reason = reason;
  }
}

const initiativeId = z.number().int().positive().max(2_147_483_647);
const fileId = z.string().regex(/^[a-z0-9]{20,40}$/);
/** Lo que llega al pedir (o cambiar) una liquidación: la campaña, el justificante opcional y la casilla del destino del dinero. */
export const requestCampaignPayoutSchema = z.object({ initiativeId, invoiceFileId: fileId.nullable(), purposeConfirmed: z.boolean() }).strict();
export type CampaignPayoutRequest = z.infer<typeof requestCampaignPayoutSchema>;
export const payoutInitiativeSchema = z.object({ initiativeId }).strict();

export interface PayoutFiguresInput extends Omit<SurplusInput, 'raisedCents' | 'absorbsGatewayCostByKorum'> {
  raisedCents: number;
  bracketFeeCents: number;
  /**
   * Bonificación comercial del Auto-Impulso aplicada al cerrar la campaña (Sprint 5.21, decisión 81), con el IVA dentro: KORUM la descuenta de su comisión,
   * así que retiene `bracketFeeCents − selfBoostCents`. Obligatoria, para que ningún llamador la olvide (0 si no hay).
   */
  selfBoostCents: number;
  maintFeeCents: number;
  gatewayFeeCents: number;
  absorbsGatewayCostByKorum: boolean;
  /** Lo que la entidad paga por las devoluciones que provocó en esta venta (Sprint 5.20b2): el cargo entero, con su IVA. */
  entityChargeCents: number;
  /** Las deudas vivas de la entidad, los umbrales y el momento en que se mira (Sprint 5.20c): la etapa de cada deuda depende del día. */
  debt: DebtCollectionInput;
}

export interface DebtCollectionInput {
  rules: DebtRules;
  debts: readonly OutstandingDebt[];
  now: Date;
  /** Se descuenta todo lo que quepa: la entidad pidió «descontad toda la deuda» (decisión 202) o está suspendida por una deuda vencida (decisión 207). */
  fullDeduction: boolean;
  /** La entidad está suspendida por una deuda vencida (decisión 207): por eso se descuenta todo lo que quepa, aunque no lo haya pedido. */
  suspendedForDebt?: boolean;
}

/** Sin deudas que descontar: solo para quien no mira lo que recibe la entidad (el BI, que mide lo de KORUM). */
export const NO_DEBT: DebtCollectionInput = Object.freeze({ rules: DEFAULT_DEBT_RULES, debts: [], now: new Date(0), fullDeduction: false });

export interface PayoutFigures {
  netPaidCents: number;
  /**
   * Comisión de KORUM: tramo y mantenimiento de la meta y, desde el Sprint 5.17b, la comisión de la reserva adicional del proyecto; desde el Sprint 5.21, ya
   * rebajada en la bonificación del Auto-Impulso (`selfBoostCents`). Es lo que se firma.
   */
  korumFeeSettledCents: number;
  /** La bonificación del Auto-Impulso que ya descuenta `korumFeeSettledCents` (decisión 81): la comisión entera es la suma de las dos. */
  selfBoostCents: number;
  gatewayInGoalCents: number;
  /** Reserva adicional del proyecto (lo recaudado por encima de la meta) con su comisión y el coste real de su pasarela (decisiones 68 y 128). */
  surplus: SurplusFigures;
  /** El cargo a la entidad: lo que se descuenta de esta liquidación y lo que queda como deuda suya (decisión 179). */
  entityCharge: { totalCents: number; deductedCents: number; debtCents: number };
  /** Lo que se descuenta de las deudas de la entidad con KORUM, de cuál y con qué etapa (decisión 191). */
  debt: DebtCollection;
}

/**
 * Neto para la entidad = recaudado − (tramo + mantenimiento) − pasarela incluida en la meta − (comisión + pasarela de la reserva adicional). Hasta el Sprint 5.17b
 * el excedente era íntegro de la entidad; desde la decisión 68 lleva el coste real de la pasarela de esos cobros y la comisión de la campaña (`surplusFigures`).
 * Desde el Sprint 5.21 (decisión 81), el tramo va rebajado en la bonificación del Auto-Impulso: lo recaudado es la meta menos la bonificación y la entidad recibe
 * lo mismo que si las familias hubieran llegado.
 */
export function payoutFigures(initiative: PayoutFiguresInput): PayoutFigures {
  if (!Number.isSafeInteger(initiative.selfBoostCents) || initiative.selfBoostCents < 0 || initiative.selfBoostCents > initiative.bracketFeeCents) {
    throw new RangeError(`La bonificación del Auto-Impulso (${initiative.selfBoostCents}) tiene que estar entre 0 y la comisión de la campaña (${initiative.bracketFeeCents}).`);
  }
  const gatewayInGoalCents = initiative.absorbsGatewayCostByKorum ? 0 : initiative.gatewayFeeCents;
  const surplus = surplusFigures(initiative);
  const korumFeeSettledCents = initiative.bracketFeeCents - initiative.selfBoostCents + initiative.maintFeeCents + surplus.surplusFeeCents;
  const beforeCharge = initiative.raisedCents - korumFeeSettledCents - gatewayInGoalCents - surplus.surplusGatewayCents;
  // El cargo se cobra de lo que queda tras la comisión de KORUM; lo que no alcanza es deuda (nunca deja el neto en negativo por sí solo).
  const { deductedCents, debtCents } = settleEntityCharge(initiative.entityChargeCents, beforeCharge);
  // Las deudas de la entidad se cobran de lo que le quedaría tras el cargo: nunca de la comisión de KORUM ni del cargo de esta misma venta.
  const debt = debtCollection(Math.max(0, beforeCharge - deductedCents), initiative.debt.debts, initiative.debt.now, initiative.debt.rules, initiative.debt.fullDeduction);
  return {
    netPaidCents: beforeCharge - deductedCents - debt.collectedCents,
    korumFeeSettledCents,
    selfBoostCents: initiative.selfBoostCents,
    gatewayInGoalCents,
    surplus,
    entityCharge: { totalCents: initiative.entityChargeCents, deductedCents, debtCents },
    debt
  };
}

/** Por qué no queda nada para la entidad: el cargo de la venta (decisión 184) o lo que debe a KORUM (decisión 191). */
export type TakenWholeBy = 'CHARGE' | 'DEBT';

/**
 * ¿Se lleva el cargo de la venta o la deuda de la entidad todo lo que queda? Entonces la plataforma cierra la liquidación sola, sin dinero para la entidad.
 * Manda la deuda: si también hay cargo, la deuda es la que se lleva lo último. `null` si a la entidad le queda algo o no hay ni cargo ni deuda.
 */
export function takenWholeBy(figures: Pick<PayoutFigures, 'netPaidCents' | 'debt' | 'entityCharge'>): TakenWholeBy | null {
  if (figures.netPaidCents !== 0) return null;
  if (figures.debt.collectedCents > 0) return 'DEBT';
  return figures.entityCharge.totalCents > 0 ? 'CHARGE' : null;
}

/**
 * ¿Siguen valiendo las cifras de una liquidación pedida? Un contracargo posterior las descuadra, y también una deuda nueva, pagada o que cambia de etapa: hay
 * que volver a pedirla (y a firmarla).
 */
export function payoutFiguresMatch(payout: { netPaidCents: number; korumFeeSettledCents: number; debtCollectedCents: number }, initiative: PayoutFiguresInput): boolean {
  const current = payoutFigures(initiative);
  return payout.netPaidCents === current.netPaidCents && payout.korumFeeSettledCents === current.korumFeeSettledCents && payout.debtCollectedCents === current.debt.collectedCents;
}

/** Último día para repartir desde el primer cobro (90 días de Paycomet) y cuántos quedan, redondeando hacia abajo. */
export function payoutWindow(firstChargeAt: Date | null, now: Date): { deadline: Date; daysLeft: number } | null {
  if (!firstChargeAt) return null;
  const deadline = new Date(firstChargeAt.getTime() + SPLIT_WINDOW_DAYS * DAY_MS);
  return { deadline, daysLeft: Math.max(0, Math.floor((deadline.getTime() - now.getTime()) / DAY_MS)) };
}

/** Por qué una liquidación que espera firmas hay que pedirla de nuevo antes de firmarla o aprobarla (Sprint 5.19). */
export type PayoutRequestAgainReason = 'PROVIDER_UNAVAILABLE' | 'CAMPAIGN_REOPENED' | 'PURPOSE_NOT_CONFIRMED';

/**
 * Solo se firma y se aprueba una liquidación hacia la cuenta de la entidad (decisión 36) y con el destino del dinero confirmado por quien la pidió (decisión
 * 149). Una antigua hacia un proveedor, o pedida antes de que existiera la casilla, se pide de nuevo. La comparten la firma (`lockTarget`), la vista previa del
 * enlace, la aprobación (`approvePayout`) y el panel; la base de datos lo exige además por su cuenta (`escrow_payout_keep_history`). Una que esperaba firmas
 * cuando la campaña volvió a recaudar (Sprint 5.24b) queda anulada hasta que se pide de nuevo.
 */
export function payoutRequestAgainReason(payout: { destinationType: 'ORGANIZATION' | 'PROVIDER'; purposeConfirmedAt: Date | null; voidedByReopenAt: Date | null }): PayoutRequestAgainReason | null {
  if (payout.destinationType !== 'ORGANIZATION') return 'PROVIDER_UNAVAILABLE';
  if (payout.voidedByReopenAt !== null) return 'CAMPAIGN_REOPENED';
  return payout.purposeConfirmedAt === null ? 'PURPOSE_NOT_CONFIRMED' : null;
}

/**
 * El destino de toda liquidación desde el Sprint 5.19 (decisión 36): la cuenta de la entidad, a su nombre y sin los datos de un proveedor (la base de datos lo
 * exige así). Lo escriben la petición, la entrega automática y el cierre sin dinero.
 */
export const organizationDestination = (legalName: string) =>
  ({
    destinationType: 'ORGANIZATION',
    beneficiaryName: legalName,
    beneficiaryIbanEnc: null,
    providerCifEnc: null,
    beneficiaryKeyVersion: null,
    beneficiaryDigest: null,
    beneficiaryIbanLast4: null,
    beneficiaryIbanBank: null
  }) as const;

/**
 * El justificante adjunto a una liquidación sigue valiendo: es de esa entidad, se subió como justificante de una liquidación y no se ha borrado. Lo comparten
 * la firma, la aprobación, la entrega automática (que lo conserva o lo suelta) y el panel: no basta con que haya un id.
 */
export const isPayoutInvoiceValid = (file: { organizationId: string | null; purpose: string; deletedAt: Date | null } | null | undefined, organizationId: string): boolean =>
  file !== null && file !== undefined && file.organizationId === organizationId && file.purpose === 'PROVIDER_INVOICE' && file.deletedAt === null;

/**
 * Las firmas que exige cada entidad ya están puestas: las dos, o solo la de Dirección con firma única. Como filtro de la base de datos, para las liquidaciones
 * de campaña y las del Fondo de actividades; la aprobación lo vuelve a evaluar todo (huella, cargo vigente, personas distintas).
 */
export const FULLY_SIGNED_WHERE: { signatures: { some: { signerRole: 'DIRECTOR' } }; OR: Array<{ organization: { signatureMode: 'SINGLE' } } | { signatures: { some: { signerRole: 'COSIGNER' } } }> } = {
  signatures: { some: { signerRole: 'DIRECTOR' } },
  OR: [{ organization: { signatureMode: 'SINGLE' } }, { signatures: { some: { signerRole: 'COSIGNER' } } }]
};

/** La misma regla como filtro de la base de datos: las liquidaciones que se pueden firmar y aprobar tal como están. */
export const SIGNABLE_PAYOUT_WHERE = { destinationType: 'ORGANIZATION', purposeConfirmedAt: { not: null } } as const;
