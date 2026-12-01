/**
 * Reintentos de las devoluciones rechazadas por PAYCOMET (`MASS_REFUND`): cuántas veces se piden antes de dejarlas en la consola sin volver a intentarlo y la clave
 * de la alerta de una devolución parcial rechazada. Viven aparte para que los lea también la liquidación (Sprint 5.19c: una devolución de vales rechazada hasta
 * agotar los reintentos deja de hacerla esperar) sin cargar la tarea entera.
 */
export const MAX_REFUND_ATTEMPTS = 5;

/** Alerta `REFUND_REJECTED` de una devolución parcial (lo no gastado de unos vales o la gestión de Mi Hucha) que PAYCOMET rechazó. */
export const partialRejectedAlertKey = (contributionId: number) => `REFUND_REJECTED:partial:${contributionId}`;
