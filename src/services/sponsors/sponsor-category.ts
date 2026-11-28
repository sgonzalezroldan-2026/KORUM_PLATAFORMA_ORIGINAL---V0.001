import { sponsorLevelOf } from '@/core/sponsors/sponsorship-rules';
import type { Db } from '@/lib/db';

/**
 * Categoría del año de un comercio en publicidad con sus ampliaciones (Sprint 5.16a, decisión 25). Sin dependencias de los pagos: la usan el cobro, la
 * admisión y las devoluciones y contracargos.
 */

/** Estados de un comercio admitido: visible (en publicidad) y con su dinero en juego. */
export const ADMITTED_SPONSOR_STATUSES = ['APPROVED', 'CREDIT_POOL'] as const;

/** Lo aportado en el año de un comercio: su pago y sus ampliaciones admitidas y no devueltas. */
export const yearTotalCents = (head: { amountCents: number; amplifications: ReadonlyArray<{ amountCents: number }> }): number =>
  head.amountCents + head.amplifications.reduce((sum, amplification) => sum + amplification.amountCents, 0);

/**
 * Recalcula la categoría del año de un comercio con la suma de su pago y sus ampliaciones (decisión 25): sube al ampliar y, si un contracargo deshace una
 * ampliación, vuelve a la que corresponde. La guarda en el año (la fila que se ve) y en sus ampliaciones, para que todas digan lo mismo.
 */
export async function refreshSponsorCategory(tx: Db, headId: number): Promise<void> {
  const head = await tx.sponsor.findUniqueOrThrow({
    where: { id: headId },
    select: { id: true, status: true, amountCents: true, organization: { select: { sponsorTiersCents: true } }, amplifications: { where: { status: { in: [...ADMITTED_SPONSOR_STATUSES] }, paidAt: { not: null } }, select: { amountCents: true } } }
  });
  const { level, rank } = sponsorLevelOf(yearTotalCents(head), head.organization.sponsorTiersCents);
  await tx.sponsor.updateMany({ where: { OR: [{ id: head.id }, { amplifiesId: head.id }] }, data: { categoryLevel: level, tierRank: rank } });
}
