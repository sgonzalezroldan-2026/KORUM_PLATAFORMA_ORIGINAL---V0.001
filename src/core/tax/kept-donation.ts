import type { Prisma } from '@/generated/prisma/client';

/**
 * Donación que **no se ha devuelto** (Regla 02 §8): ningún importe devuelto o, en Mi Hucha, devuelta solo su gestión en los 14 días (Sprint 5.15). La gestión
 * no es un donativo: devolverla no saca la donación del certificado, del Modelo 182 ni de los datos fiscales que hay que conservar. Una devolución de la donación
 * deja la aportación en `REFUNDED`, así que con `status: 'COMPLETED'` esto basta.
 */
export const KEPT_DONATION_WHERE = {
  OR: [{ refundedCents: 0 }, { partialRefund: { is: { reason: 'PLEDGE_FEE_WITHDRAWAL' } } }]
} satisfies Prisma.ContributionWhereInput;

/** Lo mismo para una fila ya leída: lo devuelto no pasa de la gestión de Mi Hucha devuelta. */
export function isKeptDonation(contribution: { refundedCents: number; partialRefund?: { reason: string; amountCents: number } | null }): boolean {
  const fee = contribution.partialRefund?.reason === 'PLEDGE_FEE_WITHDRAWAL' ? contribution.partialRefund.amountCents : 0;
  return contribution.refundedCents <= fee;
}
