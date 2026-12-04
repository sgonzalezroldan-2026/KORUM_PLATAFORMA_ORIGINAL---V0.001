import { entityChargeAmounts } from '@/core/finance/entity-refund-charge';
import { revokeOpenChallenges } from '@/core/security/double-check-email';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { lockOutstandingDebts } from '@/services/debts/entity-debts';
import { chargedRefundsOf, CHARGED_REFUND_FILTER, createEntityChargeInTx, payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { approveClosedByChargeInTx, approveClosedByDebtInTx } from '@/services/payments/payout-approval';
import { PayoutNotAllowedError } from '@/services/payments/payout-errors';
import { detachInvoice } from './campaign-payout.service';
import { payoutBlockers, READINESS_INITIATIVE_SELECT } from './payout-readiness';

/**
 * Lo que la plataforma hace sola con el cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2; decisiones 179 y 184). El cargo de una venta que
 * se liquida nace en su aprobación (`payout-approval.ts`); aquí, los otros dos momentos:
 *
 * - **La venta que el cargo se lleva entera** (`closeAllTakenWhole`, decisión 184): no queda nada para la entidad, así que nadie tiene que pedir ni firmar
 *   una liquidación. La plataforma la escribe con neto 0 y la marca `closedByChargeAt`, la aprueba, la da por hecha y cierra la venta, en una sola transacción,
 *   con las mismas comprobaciones que una liquidación (plazos de devolución cerrados, hucha y cifras cuadradas, sin suspensión). Si algo la impide, no cambia
 *   nada y se vuelve a intentar en la pasada siguiente. El cargo, su factura y lo que quede como deuda se ven en Liquidaciones.
 * - **La liquidación que la deuda de la entidad se lleva entera** (Sprint 5.20c, decisión 191): igual, con la marca `closedByDebtAt`, en cualquier campaña,
 *   evento o venta de vales conseguida de una entidad que debe algo a KORUM.
 * - **La venta que se queda sin dinero** (`bornDebtCharges`): un evento o una venta de vales que termina devuelta (`REFUNDED`) o cancelada (`CANCELLED`) no tiene
 *   liquidación de la que descontar nada: cuando ya no queda ninguna devolución por hacer, el cargo nace entero como deuda de la entidad, con su factura, que
 *   sigue el camino de las deudas de la entidad (aviso, plazo y cobro de sus liquidaciones, Sprint 5.20c).
 */

/** Ventas con alguna devolución de las que paga la entidad. */
const WITH_CHARGED_REFUNDS = { OR: [{ contributions: { some: CHARGED_REFUND_FILTER.full } }, { partialRefunds: { some: CHARGED_REFUND_FILTER.partial } }] };

const EXISTING_PAYOUT = { id: true, status: true, netPaidCents: true, purposeConfirmedAt: true, providerInvoiceFileId: true } as const;

/** De las liquidaciones de una entidad que debe algo a KORUM. */
const OWES_DEBT = { organization: { entityDebts: { some: { settledAt: null } } } };

/** Por qué no queda nada para la entidad: el cargo de la venta (decisión 184) o lo que debe a KORUM (decisión 191). */
export type TakenWholeBy = 'CHARGE' | 'DEBT';

/**
 * Escribe la liquidación con neto 0 y su marca (reutilizando la que esperaba firmas, si la había: sus firmas y sus enlaces dejan de valer) y la cierra por el
 * cargo o por la deuda. Lo comparten el cierre de la tarea y la entrega automática, cuando le toca a una liquidación que no deja nada a la entidad.
 */
export async function writeAndCloseWithoutMoneyInTx(
  tx: Db,
  input: {
    by: TakenWholeBy;
    initiativeId: number;
    organizationId: string;
    korumFeeSettledCents: number;
    debtCollectedCents: number;
    existing: { id: number; netPaidCents: number; purposeConfirmedAt: Date | null; providerInvoiceFileId: string | null } | null;
  },
  now: Date
): Promise<number> {
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId }, select: { legalName: true } });
  // Sin quién la pidió ni su confirmación del destino (no sale dinero) y sin justificante: no hay nada que justificar.
  const data = {
    destinationType: 'ORGANIZATION' as const,
    beneficiaryName: organization.legalName,
    beneficiaryIbanEnc: null,
    providerCifEnc: null,
    beneficiaryKeyVersion: null,
    beneficiaryDigest: null,
    beneficiaryIbanLast4: null,
    beneficiaryIbanBank: null,
    providerInvoiceFileId: null,
    netPaidCents: 0,
    korumFeeSettledCents: input.korumFeeSettledCents,
    debtCollectedCents: input.debtCollectedCents,
    requestedById: null,
    purposeConfirmedAt: null,
    closedByChargeAt: input.by === 'CHARGE' ? now : null,
    closedByDebtAt: input.by === 'DEBT' ? now : null,
    updatedAt: now
  };
  const { existing } = input;
  const payout = existing
    ? await tx.escrowPayout.update({ where: { id: existing.id }, data, select: { id: true } })
    : await tx.escrowPayout.create({ data: { ...data, organizationId: input.organizationId, initiativeId: input.initiativeId, createdAt: now }, select: { id: true } });
  if (existing) {
    if (existing.providerInvoiceFileId) await detachInvoice(tx, existing.providerInvoiceFileId, now);
    await revokeOpenChallenges(tx, { targetType: 'ESCROW_PAYOUT', payoutId: payout.id }, now);
  }
  const trail = { reused: existing !== null, previousPurposeConfirmedAt: existing?.purposeConfirmedAt?.toISOString() ?? null, previousNetPaidCents: existing?.netPaidCents ?? null };
  const { approved } = await (input.by === 'CHARGE' ? approveClosedByChargeInTx : approveClosedByDebtInTx)(tx, payout.id, now, trail);
  if (!approved) throw new PayoutNotAllowedError(payout.id, 'la liquidación ya no esperaba su aprobación', 'WRONG_STATUS');
  return payout.id;
}

/** Cierra una liquidación si el cargo o la deuda se la llevan entera y nada lo impide. `null` si no le toca (o algo lo impide: entonces no ha cambiado nada). */
export async function closeTakenWhole(db: Db, initiativeId: number, now: Date): Promise<{ payoutId: number; by: TakenWholeBy } | { blocked: string } | null> {
  try {
    return await inTransaction(db, async (tx) => {
      // La fila de la iniciativa ordena este cierre frente a un cobro tardío, un contracargo, una devolución o una petición de liquidación.
      const initiative = await tx.initiative.update({ where: { id: initiativeId }, data: { updatedAt: now }, select: READINESS_INITIATIVE_SELECT });
      if (initiative.status !== 'GOAL_REACHED') return null;
      const found = await tx.escrowPayout.findUnique({ where: { initiativeId }, select: { id: true } });
      // Y la de su liquidación, frente a una firma que se esté registrando.
      const existing = found ? await tx.escrowPayout.update({ where: { id: found.id }, data: { netPaidCents: { increment: 0 } }, select: EXISTING_PAYOUT }) : null;
      if (existing && existing.status !== 'PENDING_DOUBLE_CHECK') return null;
      const organization = await tx.organization.findUniqueOrThrow({ where: { id: initiative.organizationId }, select: { kybStatus: true, archivedAt: true, paycometSplitId: true } });
      // Las deudas de la entidad, bloqueadas antes de leerlas: otra liquidación suya que las descuenta a la vez espera y estas cifras no se quedan viejas.
      await lockOutstandingDebts(tx, initiative.organizationId, now);
      // Solo si lo único que falta es que quede algo: un plazo de devolución abierto o lo no gastado aún por devolver lo esperan, como a una liquidación.
      const blockers = await payoutBlockers(tx, initiative, organization, { payoutId: existing?.id ?? null, now });
      const by: TakenWholeBy | null = blockers.length !== 1 ? null : blockers[0] === 'CHARGE_TAKES_ALL' ? 'CHARGE' : blockers[0] === 'DEBT_TAKES_ALL' ? 'DEBT' : null;
      if (!by) return null;
      const { figures } = await payoutFiguresWithCharge(tx, initiative, now);
      const payoutId = await writeAndCloseWithoutMoneyInTx(
        tx,
        { by, initiativeId, organizationId: initiative.organizationId, korumFeeSettledCents: figures.korumFeeSettledCents, debtCollectedCents: figures.debt.collectedCents, existing },
        now
      );
      return { payoutId, by };
    });
  } catch (error) {
    // Una suspensión, una hucha que no cuadra… lo impide: la transacción se deshace entera y se vuelve a intentar en la pasada siguiente.
    if (error instanceof PayoutNotAllowedError) return { blocked: error.code };
    throw error;
  }
}

/**
 * Tarea diaria (`SPLIT_WINDOW_GUARD`, antes de las entregas automáticas): cierra las ventas que el cargo se lleva enteras y las liquidaciones que la deuda de la
 * entidad se lleva enteras, como mucho `limit` por pasada. Recorre todas las candidatas por identificador: las que aún dejan algo a la entidad o que algo impide
 * cerrar no se quedan al principio de la cola tapando a las demás.
 */
export async function closeAllTakenWhole(db: Db, now: Date, limit: number): Promise<{ closed: number; blocked: number }> {
  let closed = 0;
  let blocked = 0;
  let cursor = 0;
  while (closed < limit) {
    const page = await db.initiative.findMany({
      where: {
        id: { gt: cursor },
        status: 'GOAL_REACHED',
        AND: [{ OR: [{ payout: { is: null } }, { payout: { is: { status: 'PENDING_DOUBLE_CHECK' } } }] }, { OR: [{ format: 'TICKETING', entityRefundCharge: { is: null }, ...WITH_CHARGED_REFUNDS }, OWES_DEBT] }]
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: READINESS_INITIATIVE_SELECT
    });
    for (const initiative of page) {
      if (closed >= limit) break;
      // Filtro barato, sin bloquear nada: la comprobación de verdad se hace dentro, con la venta bloqueada.
      const { figures } = await payoutFiguresWithCharge(db, initiative, now);
      if (figures.netPaidCents !== 0 || (figures.entityCharge.totalCents <= 0 && figures.debt.collectedCents <= 0)) continue;
      try {
        const result = await closeTakenWhole(db, initiative.id, now);
        if (result && 'payoutId' in result) closed += 1;
        else if (result) blocked += 1;
      } catch (error) {
        blocked += 1;
        reportError(error, { stage: 'entity-charge-close', initiativeId: initiative.id });
      }
    }
    const last = page[page.length - 1];
    if (!last || page.length < limit) break;
    cursor = last.id;
  }
  return { closed, blocked };
}

/**
 * Tarea de devoluciones (`MASS_REFUND`, tras cerrar las devueltas): el cargo de las ventas que se quedan sin dinero nace entero como deuda, cuando ya no queda
 * ninguna devolución por hacer (las aprobadas y aún sin confirmar todavía pueden cambiar su coste de devolver). Una venta sin nada que cobrar deja su fila a 0 y
 * no se vuelve a mirar. Como mucho `limit` por pasada, recorriendo las candidatas por identificador: una que falla no tapa a las siguientes.
 */
export async function bornDebtCharges(db: Db, now: Date, limit: number): Promise<number> {
  const settled = {
    contributions: { none: { status: 'REFUND_PENDING' as const } },
    partialRefunds: { none: { status: { in: ['PENDING' as const, 'ON_HOLD' as const] } } }
  };
  let born = 0;
  let cursor = 0;
  while (born < limit) {
    const page = await db.initiative.findMany({
      where: { id: { gt: cursor }, format: 'TICKETING', status: { in: ['REFUNDED', 'CANCELLED'] }, entityRefundCharge: { is: null }, ...settled, AND: [WITH_CHARGED_REFUNDS] },
      orderBy: { id: 'asc' },
      take: limit,
      select: { id: true }
    });
    for (const { id } of page) {
      if (born >= limit) break;
      if (await bornDebtCharge(db, id, now)) born += 1;
    }
    const last = page[page.length - 1];
    if (!last || page.length < limit) break;
    cursor = last.id;
  }
  return born;
}

/** El cargo de una venta que se quedó sin dinero, como deuda. `false` si ya no le toca o si falla (se informa y se vuelve a intentar en la pasada siguiente). */
async function bornDebtCharge(db: Db, id: number, now: Date): Promise<boolean> {
  try {
    return await inTransaction(db, async (tx) => {
      const initiative = await tx.initiative.update({ where: { id }, data: { updatedAt: now }, select: { id: true, organizationId: true, title: true, status: true } });
      if (initiative.status !== 'REFUNDED' && initiative.status !== 'CANCELLED') return false;
      if ((await tx.entityRefundCharge.count({ where: { initiativeId: id } })) > 0) return false;
      const pending = await tx.initiative.count({ where: { id, OR: [{ contributions: { some: { status: 'REFUND_PENDING' } } }, { partialRefunds: { some: { status: { in: ['PENDING', 'ON_HOLD'] } } } }] } });
      if (pending > 0) return false;
      const amounts = entityChargeAmounts(await chargedRefundsOf(tx, initiative));
      await createEntityChargeInTx(tx, { initiative, amounts, availableCents: 0, payoutId: null }, now);
      return true;
    });
  } catch (error) {
    reportError(error, { stage: 'entity-charge-debt', initiativeId: id });
    return false;
  }
}
