import type { Prisma } from '@/generated/prisma/client';
import type { Db } from '@/lib/db';

/** El cobro de un patrocinio sin campaña de un colegio con ánimo de lucro (decisión 244, `Sponsor.initiativeId` vacío). */
const ENTITY_LEVEL_SPONSORSHIP = { type: 'SPONSORSHIP', sponsor: { initiativeId: null } } satisfies Prisma.ContributionWhereInput;

/** Lo reclamado a la entidad al cerrar el contracargo de ese cobro. */
const ENTITY_LEVEL_CLAIM = { origin: 'CHARGEBACK_CLAIM', chargebackCase: { contribution: ENTITY_LEVEL_SPONSORSHIP } } satisfies Prisma.EntityDebtWhereInput;

/** Los asientos que rebajan, dejan de reclamar o revisan esa deuda: llevan la iniciativa del caso sin llevar el cobro. */
const CLAIM_JOURNAL_KINDS = ['ENTITY_DEBT_ADJUSTMENT', 'CHARGEBACK_REVIEW'] as const;

/**
 * Los asientos de un patrocinio sin campaña: el patrocinio es del colegio y no del evento en que se apoya su cobro, así que en el BI solo cuentan en lo real de
 * la entidad, nunca en la fila de ese evento ni como coste de una campaña que fracasa. Son los de su cobro (cobro, pasarela, devolución, contracargo y su
 * cierre) y, si al cerrar su contracargo se reclamó a la entidad, los que rebajan, dejan de reclamar o revisan esa deuda (`ENTITY_DEBT_ADJUSTMENT`,
 * `CHARGEBACK_REVIEW`). Las liquidaciones que descuentan esa deuda son de otras campañas y no se tocan.
 */
export const ENTITY_LEVEL_SPONSORSHIP_JOURNAL = {
  OR: [
    { contribution: ENTITY_LEVEL_SPONSORSHIP },
    { kind: { in: [...CLAIM_JOURNAL_KINDS] }, OR: [{ debtMovements: { some: { debt: ENTITY_LEVEL_CLAIM } } }, { chargebackReview: { case: { contribution: ENTITY_LEVEL_SPONSORSHIP } } }] }
  ]
} satisfies Prisma.LedgerJournalWhereInput;

type JournalContribution = { type: string; sponsor: { initiativeId: number | null } | null } | null;

/**
 * Para sumar lo de cada iniciativa: dice si un apunte es de uno de esos asientos. El cobro se reconoce por la aportación que ya trae el apunte; los asientos de
 * la deuda se leen aparte, desde sus movimientos y revisiones (pocas filas), sin recorrer todo el libro.
 */
export async function entityLevelSponsorshipFilter(db: Db): Promise<(journalId: number, contribution: JournalContribution) => boolean> {
  const movements = await db.entityDebtMovement.findMany({ where: { debt: ENTITY_LEVEL_CLAIM, journal: { kind: { in: [...CLAIM_JOURNAL_KINDS] } } }, select: { journalId: true } });
  const reviews = await db.chargebackCaseReview.findMany({ where: { case: { contribution: ENTITY_LEVEL_SPONSORSHIP }, journalId: { not: null } }, select: { journalId: true } });
  const claimJournals = new Set<number>([...movements.map((row) => row.journalId), ...reviews.flatMap((row) => (row.journalId === null ? [] : [row.journalId]))]);
  return (journalId, contribution) => claimJournals.has(journalId) || (contribution?.type === 'SPONSORSHIP' && contribution.sponsor?.initiativeId === null);
}
