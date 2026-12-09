import { DEBT_PAYMENT_PENDING_MINUTES } from '@/core/finance/entity-debt-payment-rules';
import { naturalBalance } from '@/core/finance/ledger-accounts';
import { vatOnTopOf } from '@/core/finance/vat';
import { ENTITY_MONEY_ACCOUNTS, exitBalanceIsClear, OPEN_EXIT_STATUSES, RUNNING_INITIATIVE_STATUSES, type ExitBalance } from '@/core/entity/standing-rules';
import type { Db } from '@/lib/db';
import { CHARGED_REFUND_FILTER } from '@/services/payments/entity-charge';
import { SETTLING_PAYOUT_STATUSES } from './suspended-funds';

/**
 * Una venta devuelta o cancelada con devoluciones que paga la entidad y cuyo cargo aún no ha nacido (lo hace la tarea en su pasada siguiente, Sprint 5.20b2).
 * Es una deuda que ya se sabe que llegará: la baja no avanza ni se certifica el saldo cero hasta que nazca y se vea (Sprint 5.20c3b, decisión 216).
 */
const unbornChargesOf = (db: Db, organizationId: string) =>
  db.initiative.count({
    where: {
      organizationId,
      format: 'TICKETING',
      status: { in: ['REFUNDED', 'CANCELLED'] },
      entityRefundCharge: { is: null },
      OR: [{ contributions: { some: CHARGED_REFUND_FILTER.full } }, { partialRefunds: { some: CHARGED_REFUND_FILTER.partial } }]
    }
  });

/**
 * Lo que una entidad que se va aún tiene con KORUM (Sprint 5.20c3b, decisiones 197, 216 y 217), leído de la base: lo usan la baja al pedirse (la casilla que lo
 * reconoce), la tarea diaria (la baja operativa espera a que quede a 0), el panel y el certificado de saldo cero.
 *
 * - **Deudas:** las que no están saldadas, con lo que queda de cada una (`outstandingCents`, que lleva la base).
 * - **Contracargos abiertos:** solo los casos en que algo de ese dinero llegó a la entidad (`claimableCents > 0`), que son los únicos que KORUM le puede reclamar
 *   al cerrarlos (condiciones §7.4). Un caso que no le afecta (un cobro ya devuelto) no la retiene. Lo que se le podría reclamar incluye, desde el Sprint 5.20c3d
 *   (decisión 225), la tasa de PAYCOMET de cada caso con su IVA encima, como al cerrarlo.
 * - **Pagos de deuda que aún se mueven:** uno empezado hace menos de `DEBT_PAYMENT_PENDING_MINUTES` minutos en la página de PAYCOMET (su aviso puede llegar en
 *   cualquier momento), o lo que sobró de uno ya cobrado que la plataforma aún tiene que devolver a su medio de pago.
 * - **Cargos por nacer:** las ventas devueltas o canceladas cuyo cargo por las devoluciones aún no ha nacido (`unbornChargesOf`).
 *
 * Una detrás de otra: dentro de una transacción solo hay una conexión.
 */
export async function loadExitBalance(db: Db, organizationId: string, now: Date = new Date()): Promise<ExitBalance> {
  const debts = await db.entityDebt.aggregate({ where: { organizationId, settledAt: null }, _sum: { outstandingCents: true }, _count: { _all: true } });
  const oldestDebt = debts._count._all > 0 ? await db.entityDebt.findFirst({ where: { organizationId, settledAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } }) : null;
  const cases = await db.chargebackCase.findMany({ where: { organizationId, status: 'OPEN', claimableCents: { gt: 0 } }, select: { claimableCents: true, feeCents: true } });
  const startedSince = new Date(now.getTime() - DEBT_PAYMENT_PENDING_MINUTES * 60_000);
  const paymentsInFlight = await db.entityDebtPayment.count({
    where: {
      organizationId,
      OR: [
        { status: 'PENDING', createdAt: { gt: startedSince } },
        { status: 'COMPLETED', excessCents: { gt: 0 }, excessRefundedAt: null, excessCancelledAt: null }
      ]
    }
  });
  const chargesPending = await unbornChargesOf(db, organizationId);
  return {
    debtCents: debts._sum.outstandingCents ?? 0,
    debts: debts._count._all,
    oldestDebtId: oldestDebt?.id ?? null,
    openCases: cases.length,
    openCaseCents: cases.reduce((sum, row) => sum + row.claimableCents + row.feeCents + vatOnTopOf(row.feeCents), 0),
    paymentsInFlight,
    chargesPending
  };
}

/** ¿Queda algo en marcha, vales que aún se pueden gastar o dinero por mover a nombre de la entidad? Sin nada, empieza a contar el plazo de descarga. */
export async function entityHasPendingMoney(db: Db, organizationId: string, now: Date = new Date()): Promise<boolean> {
  // Una detrás de otra: se llama también dentro de una transacción, que solo tiene una conexión.
  const checks: Array<() => Promise<number>> = [
    () => db.initiative.count({ where: { organizationId, status: { in: [...RUNNING_INITIATIVE_STATUSES] } } }),
    // Una venta de vales ya liquidada sigue en marcha mientras sus vales valgan: las familias tienen que poder gastarlos (auditorías del 5.10d, A2 y H9).
    () => db.initiative.count({ where: { organizationId, ticketSubtype: 'VOUCHER', voucherCancelledAt: null, voucherValidUntil: { gt: now }, status: { in: ['GOAL_REACHED', 'CLOSED'] } } }),
    () => db.escrowPayout.count({ where: { organizationId, status: { in: [...SETTLING_PAYOUT_STATUSES] } } }),
    () => db.activityFundPayout.count({ where: { organizationId, status: { in: ['PENDING_DOUBLE_CHECK', 'APPROVED', 'PROCESSING', 'FAILED'] } } }),
    () => db.contribution.count({ where: { organizationId, status: 'REFUND_PENDING' } }),
    () => db.partialRefund.count({ where: { organizationId, status: { in: ['PENDING', 'ON_HOLD'] } } }),
    // Su deuda tiene que nacer antes de que la baja avance, para que se vea y se pague (Sprint 5.20c3b, decisión 216).
    () => unbornChargesOf(db, organizationId)
  ];
  for (const check of checks) {
    if ((await check()) > 0) return true;
  }
  const balances = await entityBalances(db, organizationId, [...ENTITY_MONEY_ACCOUNTS]);
  return [...balances.values()].some((balance) => balance !== 0);
}

/** Saldo de cada cuenta del libro mayor a nombre de la entidad (por la entidad del apunte o por la de su campaña). */
async function entityBalances(db: Db, organizationId: string, accounts: Array<(typeof ENTITY_MONEY_ACCOUNTS)[number]>): Promise<Map<string, number>> {
  const sums = await db.escrowLedgerEntry.groupBy({
    by: ['account', 'direction'],
    where: { account: { in: accounts }, OR: [{ organizationId }, { initiative: { organizationId } }] },
    _sum: { amountCents: true }
  });
  const byAccount = new Map<string, { debit: number; credit: number }>();
  for (const row of sums) {
    const current = byAccount.get(row.account) ?? { debit: 0, credit: 0 };
    if (row.direction === 'DEBIT') current.debit += row._sum.amountCents ?? 0;
    else current.credit += row._sum.amountCents ?? 0;
    byAccount.set(row.account, current);
  }
  return new Map([...byAccount].map(([account, { debit, credit }]) => [account, naturalBalance(account as (typeof ENTITY_MONEY_ACCOUNTS)[number], debit, credit)]));
}

/**
 * ¿Se puede emitir hoy el certificado de saldo cero (decisión 217; condiciones para entidades §15.1)? Solo con la baja pedida (o el cierre de KORUM anunciado),
 * sin nada que deber ni contracargos abiertos que se le puedan reclamar, sin pagos de deuda que aún se muevan, sin cargos de devoluciones por nacer y sin nada
 * en marcha ni dinero por mover: lo mismo que espera la tarea diaria para abrir los 30 días de descarga. Así el certificado nunca dice «no debe nada» con una
 * deuda que ya se sabe que llegará. Lo usan la ruta del certificado, los ajustes y el aviso fijo del panel.
 */
export async function zeroBalanceCertificateAvailable(db: Db, organizationId: string, now: Date = new Date(), balance?: ExitBalance): Promise<boolean> {
  const open = await db.organizationExit.count({ where: { organizationId, status: { in: [...OPEN_EXIT_STATUSES] } } });
  if (open === 0) return false;
  if (!exitBalanceIsClear(balance ?? (await loadExitBalance(db, organizationId, now)))) return false;
  return !(await entityHasPendingMoney(db, organizationId, now));
}
