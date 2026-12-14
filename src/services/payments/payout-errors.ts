/**
 * Por qué una liquidación de campaña no se aprueba o no se envía (separado de `split-transfer.service.ts` en el Sprint 5.19 para que cada módulo quede por
 * debajo de las 300 líneas, Regla 04 §3, y para que lo compartan la aprobación, el envío y la resolución manual de repartos sin importarse en círculo).
 */

/** Por qué no se aprueba o no se envía: lo traduce la pantalla de quien firma (Sprint 4.4a). */
export type PayoutBlockCode =
  | 'NOT_GOAL'
  | 'SPONSORS_PENDING'
  | 'FIGURES_CHANGED'
  | 'ESCROW_MISMATCH'
  | 'KYB_NOT_VERIFIED'
  | 'DESTINATION_ACCOUNT_MISSING'
  | 'INVOICE_INVALID'
  | 'PROVIDER_UNAVAILABLE'
  /** Falta la confirmación del destino del dinero de quien la pidió (decisión 149): hay que pedirla de nuevo. */
  | 'PURPOSE_NOT_CONFIRMED'
  /** La campaña volvió a recaudar con esta liquidación esperando firmas (Sprint 5.24b): hay que pedirla de nuevo. */
  | 'CAMPAIGN_REOPENED'
  | 'SIGNATURES'
  | 'WINDOW_EXPIRED'
  | 'REFUND_WINDOW_OPEN'
  /** Una devolución parcial retenida que revisa el Super-Admin (Sprint 5.19c): liquidar antes dejaría su dinero fuera de la campaña ya cerrada. */
  | 'REFUND_UNDER_REVIEW'
  /** KORUM ha suspendido la entidad o esa campaña (Sprint 5.10d) y no ha dejado liquidar su dinero: no sale nada hacia la entidad. */
  | 'ENTITY_SUSPENDED'
  /** Entrega automática (Sprint 5.19a2): aún no ha llegado el día 85 del cobro más antiguo, así que sin firmas no sale nada. */
  | 'AUTO_NOT_DUE'
  /** Entrega automática: tras las comisiones no queda nada que entregar a la entidad. */
  | 'NOTHING_TO_PAY'
  /** El cargo por las devoluciones que provocó la entidad se lleva todo (Sprint 5.20b2): no hay nada que entregar; la venta la cierra la plataforma. */
  | 'CHARGE_TAKES_ALL'
  | 'WRONG_STATUS';

export class PayoutNotAllowedError extends Error {
  readonly code: PayoutBlockCode;

  constructor(payoutId: number, reason: string, code: PayoutBlockCode = 'WRONG_STATUS') {
    super(`La liquidación ${payoutId} no se puede ejecutar: ${reason}.`);
    this.name = 'PayoutNotAllowedError';
    this.code = code;
  }
}
