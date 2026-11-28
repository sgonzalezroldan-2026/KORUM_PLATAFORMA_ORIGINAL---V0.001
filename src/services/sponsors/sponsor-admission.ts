import { getAccountBalance } from '@/core/finance/ledger-balances';
import { postJournal } from '@/core/finance/ledger.service';
import { notifySigners } from '@/core/jobs/notify';
import { splitDeadline } from '@/core/sponsors/activity-fund-rules';
import type { Db } from '@/lib/db';
import { PaymentReconciliationError } from '@/services/payments/payment-reversals';
import { ADMITTED_SPONSOR_STATUSES } from './sponsor-category';

export { ADMITTED_SPONSOR_STATUSES, refreshSponsorCategory, yearTotalCents } from './sponsor-category';

/**
 * Lo que pasa cuando un comercio queda **admitido** (Sprint 5.16a), sea por la moderación de la entidad (modo publicidad), al pagar (modo donación, sin
 * moderación) o al ampliar (un comercio ya admitido en publicidad). Funciones dentro de la transacción de quien llama, con la campaña ya bloqueada.
 *
 * - `activateMatchingPool`: activa su bolsa Matching 2x en la campaña, si sigue recaudando. En donación la bolsa es anónima (decisión 23).
 * - `depositEntityVat`: el IVA de la entidad (modo publicidad) pasa de la espera al Fondo de actividades de la entidad (decisión del promotor del 2026-11-27).
 * - `findAmplifiable`: el mismo comercio (por su NIF) ya admitido en publicidad este año (decisión 25); su categoría con la suma, en `sponsor-category.ts`.
 */

export class MatchingPoolTakenError extends Error {
  constructor(initiativeId: number) {
    super(`La bolsa Matching 2x de la iniciativa ${initiativeId} ya la tiene otro comercio.`);
    this.name = 'MatchingPoolTakenError';
  }
}

interface PoolSponsor {
  id: number;
  initiativeId: number;
  amountCents: number;
  name: string;
  mode: 'DONATION' | 'ADVERTISING';
}

/**
 * Activa la bolsa Matching 2x del comercio en su campaña, si sigue recaudando (en una que ya no admite donaciones nadie la liberaría: se queda en
 * `MATCHING_POOL` y la reasigna la tarea de comercios). La bolsa debe estar entera en el libro. Si la campaña ya tiene otra bolsa activa, la moderación lo
 * rechaza (`THROW`); un cobro que ya ha entrado no se puede rechazar, así que su bolsa espera igual que en una campaña cerrada (`KEEP`).
 */
export async function activateMatchingPool(tx: Db, sponsor: PoolSponsor, onTaken: 'THROW' | 'KEEP'): Promise<boolean> {
  const initiative = await tx.initiative.findUniqueOrThrow({ where: { id: sponsor.initiativeId }, select: { matchingPoolTotalCents: true, status: true } });
  if (initiative.status !== 'FUNDRAISING') return false;
  if (initiative.matchingPoolTotalCents > 0) {
    if (onTaken === 'THROW') throw new MatchingPoolTakenError(sponsor.initiativeId);
    return false;
  }
  const { balanceCents } = await getAccountBalance(tx, 'MATCHING_POOL', { initiativeId: sponsor.initiativeId, sponsorId: sponsor.id });
  if (balanceCents !== sponsor.amountCents) throw new PaymentReconciliationError(`La bolsa Matching 2x del comercio ${sponsor.id} tiene ${balanceCents} céntimos y su nivel es ${sponsor.amountCents}.`);
  // En donación la bolsa es anónima: la ficha dice «un comercio del barrio duplica tu aportación», sin su nombre (decisión 23).
  await tx.initiative.update({
    where: { id: sponsor.initiativeId },
    data: { matchingPoolTotalCents: sponsor.amountCents, matchingPoolRemainingCents: sponsor.amountCents, matchingSponsorName: sponsor.mode === 'DONATION' ? null : sponsor.name }
  });
  return true;
}

/**
 * Pasa al Fondo de actividades de la entidad el IVA de la entidad que pagó un comercio en modo publicidad, al quedar admitido. Desde el Fondo la entidad lo
 * liquida a su cuenta con sus firmas, desde el cobro del comercio y dentro de los 90 días de PAYCOMET. Repetirla no mueve nada: la espera ya está vacía.
 */
export async function depositEntityVat(tx: Db, sponsorId: number, now: Date): Promise<{ movedCents: number }> {
  const sponsor = await tx.sponsor.findUniqueOrThrow({
    where: { id: sponsorId },
    select: { id: true, organizationId: true, entityVatCents: true, contribution: { select: { id: true, status: true, createdAt: true, paycometOrder: true } } }
  });
  if (sponsor.entityVatCents === 0 || sponsor.contribution?.status !== 'COMPLETED') return { movedCents: 0 };
  const { balanceCents } = await getAccountBalance(tx, 'SPONSOR_ENTITY_VAT', { organizationId: sponsor.organizationId, sponsorId: sponsor.id });
  if (balanceCents <= 0) return { movedCents: 0 };
  if (balanceCents > sponsor.entityVatCents) throw new PaymentReconciliationError(`El IVA de la entidad del comercio ${sponsor.id} en espera (${balanceCents}) pasa de lo cobrado (${sponsor.entityVatCents}).`);

  const deposit = await tx.activityFundDeposit.create({
    data: { organizationId: sponsor.organizationId, sponsorId: sponsor.id, contributionId: sponsor.contribution.id, amountCents: balanceCents, kind: 'ENTITY_VAT', createdAt: now },
    select: { id: true }
  });
  await postJournal(tx, {
    idempotencyKey: `fund:deposit:${deposit.id}`,
    kind: 'ACTIVITY_FUND_DEPOSIT',
    description: `IVA de la entidad del comercio ${sponsor.id} al Fondo de actividades`,
    organizationId: sponsor.organizationId,
    contributionId: sponsor.contribution.id,
    paycometReference: sponsor.contribution.paycometOrder,
    occurredAt: now,
    createdById: 'system',
    lines: [
      { account: 'SPONSOR_ENTITY_VAT', direction: 'DEBIT', amountCents: balanceCents, organizationId: sponsor.organizationId, sponsorId: sponsor.id },
      { account: 'ORG_ACTIVITY_FUND', direction: 'CREDIT', amountCents: balanceCents, organizationId: sponsor.organizationId, sponsorId: sponsor.id }
    ]
  });
  await notifySigners(tx, sponsor.organizationId, 'activityFund.received', `deposit:${deposit.id}`, { amountCents: balanceCents, deadline: splitDeadline(sponsor.contribution.createdAt).toISOString(), source: 'ENTITY_VAT' });
  return { movedCents: balanceCents };
}

/**
 * El año vigente de un comercio admitido en publicidad con este NIF en la entidad: el que se ve y al que suma una ampliación. Una ampliación nunca es un año
 * (apunta a uno). Si la entidad ya no está en publicidad, no hay ampliaciones (decisión del promotor del 2026-11-27).
 */
export async function findAmplifiable(db: Db, organizationId: string, cifHmac: string, now: Date) {
  return db.sponsor.findFirst({
    where: {
      organizationId,
      cifHmac,
      mode: 'ADVERTISING',
      amplifiesId: null,
      status: { in: [...ADMITTED_SPONSOR_STATUSES] },
      paidAt: { not: null },
      expiresAt: { gt: now },
      organization: { sponsorMode: 'ADVERTISING' }
    },
    orderBy: [{ expiresAt: 'desc' }, { id: 'desc' }],
    select: { id: true, name: true, amountCents: true, expiresAt: true, amplifications: { where: { status: { in: [...ADMITTED_SPONSOR_STATUSES] }, paidAt: { not: null } }, select: { amountCents: true } } }
  });
}
