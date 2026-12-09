/**
 * Estados de la liquidación de una campaña (Sprint 4.4a; `CANCELLED` desde el Sprint 5.20c3c, N83).
 *
 * Una liquidación que espera firmas (`PENDING_DOUBLE_CHECK`) aún no ha movido nada, y una anulada (`CANCELLED`: la campaña se devolvió o se canceló mientras
 * esperaba firmas, y la anula la propia base) ya no lo moverá nunca. El dinero solo ha salido, o está saliendo, hacia la entidad en las aprobadas: aprobada,
 * enviándose, enviada o con un envío fallido que se reintenta. Quien pregunta «¿ya se liquidó?» usa esta lista, nunca «no está esperando firmas»: una anulada
 * no está liquidada, y su campaña se devuelve entera.
 */
export const SETTLED_PAYOUT_STATUSES = ['APPROVED', 'PROCESSING', 'EXECUTED', 'FAILED'] as const;
export type SettledPayoutStatus = (typeof SETTLED_PAYOUT_STATUSES)[number];

/** `true` si la liquidación de la campaña ya está aprobada (su dinero salió o está saliendo hacia la entidad). Sin liquidación, `false`. */
export const payoutHasLeft = (status: string | null | undefined): boolean => status !== null && status !== undefined && (SETTLED_PAYOUT_STATUSES as readonly string[]).includes(status);
