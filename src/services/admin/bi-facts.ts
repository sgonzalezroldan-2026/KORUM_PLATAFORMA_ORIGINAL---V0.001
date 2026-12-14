import { effectiveGatewayRates } from '@/core/finance/gateway-rates';
import { projectGuaranteeContributionsAt100, type GuaranteeSample } from '@/core/finance/bi-analytics.service';
import { BI_OPEN_STATUSES, type BiInitiativeFacts, type BiOrganizationFacts } from '@/core/finance/bi-aggregate';
import { getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { calculateStudioTicketingTCO } from '@/core/finance/tco.service';
import { NO_DEBT, payoutFigures } from '@/core/payouts/campaign-payout-rules';
import { readConsistently, type Db } from '@/lib/db';
import type { KorumGlobalRulesCents } from '@/types/korum.types';
import { ENTITY_LEVEL_SPONSORSHIP_JOURNAL } from './bi-entity-sponsorship';
import { emptyLedger, loadLedgerPerInitiative, REAL_REVENUE_ACCOUNTS, sunkCostsOf } from './bi-ledger';
import { loadKorumSuspensionRefundIds } from './korum-suspension-refunds';

/**
 * Lectura de los datos del BI (Sprint 5.1): iniciativas, entidades y lo cobrado según el libro mayor. Solo lectura y sin decidir nada:
 * las cifras que se muestran salen de `src/core/finance/bi-aggregate.ts`. Quien llama ya pasó `authorizeSuperadmin`.
 */

/** Tope de iniciativas que lee una vista: si hay más, la consola lo dice en vez de cortar en silencio. */
export const BI_MAX_INITIATIVES = 1000;

export async function loadGlobalRules(db: Db): Promise<KorumGlobalRulesCents> {
  const config = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } });
  return {
    exemptLimitCents: config.exemptLimitCents,
    bracketMode: config.bracketMode,
    t1MaxCents: config.t1MaxCents,
    t2MaxCents: config.t2MaxCents,
    t1Bps: config.t1Bps,
    t2Bps: config.t2Bps,
    t3Bps: config.t3Bps,
    sponsorFeeBps: config.sponsorFeeBps,
    sponsorDonationFeeBps: config.sponsorDonationFeeBps,
    fullIntegrityCheckCents: config.fullIntegrityCheckCents,
    guaranteePresetsCents: config.guaranteePresetsCents,
    defaultGuaranteeIdx: config.defaultGuaranteeIdx,
    gatewayPctBps: config.gatewayPctBps,
    gatewayFixedCents: config.gatewayFixedCents,
    topupFeeCents: config.topupFeeCents,
    topupFeeBps: config.topupFeeBps,
    ticketFeeFixedCents: config.ticketFeeFixedCents,
    ticketFeeBps: config.ticketFeeBps,
    voucherFeeFixedCents: config.voucherFeeFixedCents,
    voucherFeeBps: config.voucherFeeBps,
    maintActive: config.maintActive,
    maintPerInitCents: config.maintPerInitCents,
    maintAnnualCapCents: config.maintAnnualCapCents,
    exemptCapPerCampaignCents: config.exemptCapPerCampaignCents,
    exemptCapPerCampaignBps: config.exemptCapPerCampaignBps
  };
}

const INITIATIVE_SELECT = {
  id: true, walletEscrowId: true, title: true, organizationId: true, status: true, format: true, quarter: true, closesAt: true, goalCents: true, raisedCents: true, totalContributions: true,
  bracketFeeCents: true, maintFeeCents: true, gatewayFeeCents: true, gatewayVatOnTop: true, absorbsGatewayCostByKorum: true, ticketPriceCents: true, ticketMax: true, ticketsSold: true, ticketFeeMode: true, digitalFeeFixedCents: true, digitalFeeBps: true,
  ticketSubtype: true,
  // Auto-Impulso (Sprint 5.21): armado y bonificación aplicada.
  selfBoostArmedAt: true, selfBoostCents: true,
  // Una venta que KORUM canceló, o una campaña con presupuesto que devolvió, al devolver el dinero de una suspensión (decisiones 238 y 241): sus devoluciones
  // llevan esa causa.
  contributions: { where: { refundCause: 'KORUM_SUSPENSION' }, select: { id: true }, take: 1 },
  partialRefunds: { where: { causedByKorum: true, reason: 'VOUCHER_SALE_CANCELLED' }, select: { id: true }, take: 1 },
  // Reserva adicional del proyecto (Sprint 5.17b): su pasarela se retiene al liquidar junto a la de la meta.
  overGoalCents: true, overGoalGatewayCents: true, bracketRateAppliedBps: true,
  // Suspendida ella o su entidad (Sprint 5.10d): sin 💎.
  suspensions: { where: { liftedAt: null }, select: { id: true }, take: 1 },
  organization: { select: { suspensions: { where: { liftedAt: null, initiativeId: null }, select: { id: true }, take: 1 } } }
} as const;


/** Estados de una campaña con presupuesto que KORUM ya devolvió por una suspensión (`refundSuspendedInitiativeInTx`: `REFUNDING` y, al terminar, `REFUNDED`; sin nada aportado, `CANCELLED`). */
const KORUM_REFUNDED_BUDGET_STATUSES: ReadonlySet<string> = new Set(['REFUNDING', 'REFUNDED', 'CANCELLED']);

/**
 * ¿La canceló o la devolvió KORUM por una suspensión? Una venta de entradas o de vales (decisión 238, N85) o, desde el cambio aparte tras el Sprint 5.21, una campaña
 * con presupuesto (decisión 241, N117): su neto negativo es una decisión de KORUM y no enciende el 🚨 ni ofrece «Ajustar precios». La campaña, solo ya devuelta o
 * cerrada: la que se devuelve sola al vencer sin decisión, aunque la entidad esté suspendida (decisión 126), no es de KORUM y sí avisa.
 */
function korumCancelledOf(initiative: { id: number; format: string; status: string; contributions: unknown[]; partialRefunds: unknown[] }, korumCancelledIds: ReadonlySet<number>): boolean {
  const byKorum = korumCancelledIds.has(initiative.id) || initiative.contributions.length > 0 || initiative.partialRefunds.length > 0;
  if (initiative.format === 'TICKETING') return byKorum;
  return byKorum && KORUM_REFUNDED_BUDGET_STATUSES.has(initiative.status);
}

export interface BiFacts {
  organizations: BiOrganizationFacts[];
  initiatives: BiInitiativeFacts[];
  truncated: boolean;
  /** Ingresos reales por entidad, en el formato de `calculateRealRevenueFromLedger`. */
  ledgerBalancesByOrganization: Awaited<ReturnType<typeof getBalancesByOrganization>>;
}

const addSample = (sample: GuaranteeSample, part: GuaranteeSample): void => {
  sample.contributions += part.contributions;
  sample.contributionsWithGuarantee += part.contributionsWithGuarantee;
  sample.guaranteeCents += part.guaranteeCents;
};

/**
 * Todas las lecturas del BI, en la misma foto de la base (N65): un ajuste de deuda o un cobro que llega entre dos de ellas no deja las filas y lo real sin cuadrar
 * hasta recargar. Solo lectura, una tras otra (la transacción usa una sola conexión); con un cliente ya dentro de una transacción, lee en la suya.
 */
function readBiSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const organizations = await tx.organization.findMany({
      where: { archivedAt: null },
      orderBy: { name: 'asc' },
      select: {
        id: true, slug: true, name: true, province: true, health: true, medalRank: true, completedThisYear: true, completedHistorical: true, activeSponsorsCount: true, historicalSponsorsCount: true,
        customRules: true, ticketFeeFixedCents: true, ticketFeeBps: true, donationPresetsCents: true, defaultDonationIdx: true, gatewayPctBps: true, gatewayFixedCents: true
      }
    });
    // Las campañas abiertas entran siempre (proyección y KPIs): el tope solo recorta las ya terminadas, las más antiguas primero.
    const openInitiatives = await tx.initiative.findMany({ where: { organization: { archivedAt: null }, status: { in: [...BI_OPEN_STATUSES] } }, orderBy: { id: 'desc' }, select: INITIATIVE_SELECT });
    // Una venta cancelada entra solo si tiene cargo por las devoluciones que provocó (Sprint 5.20b2): su ingreso, su coste de devolver y lo que KORUM deje de
    // reclamar de su deuda (Sprint 5.20c) son de su fila, como en una venta devuelta. Lo mismo una iniciativa cancelada con una deuda por incumplimiento
    // (Sprint 5.20c3): la penalización y lo que se deje de reclamar de ella son de su fila. Y cualquier otra cancelada con algún apunte en las cuentas del BI
    // (Sprint 5.20c3b, N64), como la venta que cancela KORUM por una suspensión, cuyas devoluciones no paga la entidad: su pasarela y su coste de devolver bajan
    // el neto de la entidad y tienen que salir en alguna fila; los de un patrocinio sin campaña (decisión 244), solo en lo real de la entidad.
    const otherInitiatives = await tx.initiative.findMany({
      where: {
        organization: { archivedAt: null },
        OR: [
          { status: { notIn: ['BUDGETING', 'CANCELLED', ...BI_OPEN_STATUSES] } },
          { status: 'CANCELLED', entityRefundCharge: { isNot: null } },
          { status: 'CANCELLED', entityDebts: { some: { origin: 'BREACH' } } },
          { status: 'CANCELLED', ledgerJournals: { some: { entries: { some: { account: { in: [...REAL_REVENUE_ACCOUNTS] } } }, NOT: ENTITY_LEVEL_SPONSORSHIP_JOURNAL } } }
        ]
      },
      orderBy: { id: 'desc' },
      take: BI_MAX_INITIATIVES + 1,
      select: INITIATIVE_SELECT
    });
    // Una sola consulta para el número de donaciones, su importe y la aportación voluntaria: agrupa por el valor de la garantía (pocos valores
    // distintos), así el número con garantía y su suma salen de la misma lectura y nunca pueden ser incoherentes entre sí.
    const donations = await tx.contribution.groupBy({ by: ['initiativeId', 'guaranteeContributionCents'], where: { type: 'DONATION', status: 'COMPLETED' }, _count: { _all: true }, _sum: { amountCents: true } });
    const sponsors = await tx.sponsor.groupBy({ by: ['initiativeId'], where: { status: 'APPROVED', initiativeId: { not: null } }, _sum: { feeGeneratedCents: true } });
    const ledger = await loadLedgerPerInitiative(tx);
    const balances = await getBalancesByOrganization(tx, REAL_REVENUE_ACCOUNTS);
    // Ventas y eventos que KORUM canceló, y campañas con presupuesto que devolvió, al devolver el dinero de una suspensión (decisiones 238 y 241).
    const korumCancelledIds = await loadKorumSuspensionRefundIds(tx);
    return { organizations, openInitiatives, otherInitiatives, donations, sponsors, ledger, balances, korumCancelledIds };
  };
  return readConsistently(db, read, 60_000);
}

export async function loadBiFacts(db: Db, rules: KorumGlobalRulesCents): Promise<BiFacts> {
  const { organizations, openInitiatives, otherInitiatives, donations, sponsors, ledger, balances, korumCancelledIds } = await readBiSnapshot(db);

  const truncated = otherInitiatives.length > BI_MAX_INITIATIVES;
  const visible = [...openInitiatives, ...(truncated ? otherInitiatives.slice(0, BI_MAX_INITIATIVES) : otherInitiatives)];
  const organizationById = new Map(organizations.map((organization) => [organization.id, organization]));
  const donationSample = new Map<number, GuaranteeSample & { amountCents: number }>();
  for (const row of donations) {
    const sample = donationSample.get(row.initiativeId) ?? { contributions: 0, contributionsWithGuarantee: 0, guaranteeCents: 0, amountCents: 0 };
    sample.contributions += row._count._all;
    sample.amountCents += row._sum.amountCents ?? 0;
    if (row.guaranteeContributionCents > 0) {
      sample.contributionsWithGuarantee += row._count._all;
      sample.guaranteeCents += row.guaranteeContributionCents * row._count._all;
    }
    donationSample.set(row.initiativeId, sample);
  }
  const sponsorFee = new Map(sponsors.map((row) => [row.initiativeId, row._sum.feeGeneratedCents ?? 0]));

  // Muestras de la aportación voluntaria: la de cada entidad (si ya tiene datos) y la de toda la plataforma.
  const platformSample: GuaranteeSample = { contributions: 0, contributionsWithGuarantee: 0, guaranteeCents: 0 };
  const entitySamples = new Map<string, GuaranteeSample>();
  const organizationOfInitiative = new Map<number, string>(visible.map((initiative) => [initiative.id, initiative.organizationId]));
  for (const [initiativeId, sample] of donationSample) {
    const organizationId = organizationOfInitiative.get(initiativeId);
    if (organizationId === undefined) continue; // Una iniciativa fuera de la vista (borrador, cancelada sin nada en el libro o de una entidad cerrada) no cuenta.
    addSample(platformSample, sample);
    const entity = entitySamples.get(organizationId) ?? { contributions: 0, contributionsWithGuarantee: 0, guaranteeCents: 0 };
    addSample(entity, sample);
    entitySamples.set(organizationId, entity);
  }

  const facts: BiInitiativeFacts[] = [];
  for (const initiative of visible) {
    const organization = organizationById.get(initiative.organizationId);
    if (!organization) continue;
    const money = ledger.get(initiative.id) ?? emptyLedger();
    const donation = donationSample.get(initiative.id);
    const realizedGuaranteeCents = money.guarantee;
    const projection = projectGuaranteeContributionsAt100({
      goalCents: initiative.goalCents,
      // Lo que cubre la bonificación del Auto-Impulso no lo pagará nadie: no se proyectan aportaciones voluntarias para ese hueco (Sprint 5.21).
      raisedCents: initiative.raisedCents + initiative.selfBoostCents,
      donationsCount: donation?.contributions ?? 0,
      donationsCents: donation?.amountCents ?? 0,
      realizedGuaranteeCents,
      defaultDonationTicketCents: organization.donationPresetsCents[organization.defaultDonationIdx] ?? 0,
      entitySample: entitySamples.get(initiative.organizationId) ?? { contributions: 0, contributionsWithGuarantee: 0, guaranteeCents: 0 },
      platformSample
    });
    // La línea de la pasarela que retiene la liquidación, con la misma cuenta que ella (`payoutFigures`): la fila de una campaña ya liquidada saca de aquí, y de
    // lo recuperado en el libro, la cuota de IVA que KORUM asumió (`settledGatewayVatCents`). Sin el cargo a la entidad por sus devoluciones (Sprint 5.20b2): solo
    // cambia lo que recibe la entidad, no la línea de la pasarela, y lo que KORUM recupera con él ya está en el libro mayor. Tampoco las deudas de la entidad (Sprint 5.20c).
    const payout = payoutFigures({ ...initiative, entityChargeCents: 0, debt: NO_DEBT });
    // Una venta de vales no se proyecta (sus gastos de gestión van por compra y no se sabe cuántas compras habrá): cuenta solo lo ya cobrado (Regla 02 §10).
    const voucherSale = initiative.ticketSubtype === 'VOUCHER';
    const ticketing = !voucherSale && initiative.format === 'TICKETING' && initiative.ticketPriceCents !== null && initiative.ticketMax !== null && initiative.ticketFeeMode !== null;
    const ticketPlan = ticketing
      ? calculateStudioTicketingTCO({
          ticketPriceCents: initiative.ticketPriceCents!,
          ticketMax: initiative.ticketMax!,
          feeMode: initiative.ticketFeeMode!,
          // La tarifa con la que se publicó la taquilla (Sprint 5.18): las entradas que faltan se venderán con ella. Solo una anterior que no la guardó usa la de hoy.
          digitalFeeConfig:
            initiative.digitalFeeFixedCents !== null && initiative.digitalFeeBps !== null
              ? { fixedCents: initiative.digitalFeeFixedCents, pctBps: initiative.digitalFeeBps }
              : organization.customRules
                ? { fixedCents: organization.ticketFeeFixedCents, pctBps: organization.ticketFeeBps }
                : { fixedCents: rules.ticketFeeFixedCents, pctBps: rules.ticketFeeBps },
          // El coste de PAYCOMET de la entidad, si tiene uno propio (Sprint 5.20a2, decisión 172).
          gatewayConfig: effectiveGatewayRates(rules, organization),
          maintFeeCents: initiative.maintFeeCents
        })
      : null;
    // Lo ya cobrado más lo que dejarán las entradas que faltan por vender, al margen modelado de una entrada: la proyección nunca queda por
    // debajo de lo cobrado (las compras de varias entradas comparten el fijo de la pasarela, así que lo real suele superar al modelo).
    // Una taquilla no retiene pasarela al liquidar: lo que recupera en `GATEWAY_FEES_RECOVERED` es la del cargo a la entidad por sus devoluciones (Sprint 5.20b2),
    // que devuelve a KORUM la pasarela de esos cobros. Cuenta en su margen, como la gestión que vuelve a cobrar con él.
    const ticketMarginRealizedCents = money.ticketFee - money.gatewayTicket + (initiative.format === 'TICKETING' ? money.gatewayRecovered : 0);
    const remainingTickets = ticketPlan ? Math.max(0, initiative.ticketMax! - initiative.ticketsSold) : 0;
    // Sin plan de taquilla (campaña de presupuesto o sin precio) no hay nada que proyectar, pero lo ya cobrado no se pierde.
    const ticketMarginAt100Cents = ticketPlan ? ticketMarginRealizedCents + remainingTickets * ticketPlan.netKorumMarginPerTicketCents : ticketMarginRealizedCents;
    // En taquilla solo se cobra el mantenimiento que la recaudación cubre: lo que no alcanza no es ingreso (`maintShortfallCents`).
    // Una venta de vales tampoco proyecta su mantenimiento (su regla proporcional llega con su liquidación, Sprint 5.14c): solo cuenta el ya asentado, que en el
    // libro ya está sin IVA (Sprint 5.20a). El de las demás llega como se publicó, con el IVA dentro, y la fila lo cuenta por su base.
    const maintFeeCents = voucherSale ? 0 : initiative.maintFeeCents - (ticketPlan?.maintShortfallCents ?? 0);
    facts.push({
      id: initiative.id,
      walletEscrowId: initiative.walletEscrowId,
      title: initiative.title,
      organizationId: organization.id,
      organizationName: organization.name,
      organizationSlug: organization.slug,
      province: organization.province,
      status: initiative.status,
      format: initiative.format,
      quarter: initiative.quarter,
      closesAt: initiative.closesAt.toISOString(),
      goalCents: initiative.goalCents,
      raisedCents: initiative.raisedCents,
      totalContributions: initiative.totalContributions,
      bracketFeeCents: initiative.bracketFeeCents,
      maintFeeCents,
      maintFeeSettledBaseCents: voucherSale ? money.maintFee : 0,
      gatewayFeeCents: initiative.gatewayFeeCents,
      gatewayVatOnTop: initiative.gatewayVatOnTop,
      absorbsGatewayCostByKorum: initiative.absorbsGatewayCostByKorum,
      realizedGuaranteeCents,
      projectedGuaranteeAt100Cents: projection.projectedCents,
      approvedSponsorsFeeCents: sponsorFee.get(initiative.id) ?? 0,
      ticketMarginAt100Cents,
      ticketMarginRealizedCents,
      huchaTopupNetCents: money.topupFee - money.gatewayHucha,
      settled: {
        sourcesCents: {
          bracketFeeCents: money.bracketFee,
          supportGuaranteeCents: money.guarantee,
          sponsorFeeCents: money.sponsorFee,
          digitalTicketFeeCents: money.ticketFee,
          maintFeeCents: money.maintFee,
          huchaTopupFeeCents: money.topupFee
        },
        costsCents: money.gatewayExpense - money.gatewayRecovered,
        sunkCostsCents: sunkCostsOf(money),
        gatewayRetainedCents: payout.gatewayInGoalCents + payout.surplus.surplusGatewayCents,
        gatewayRecoveredCents: money.gatewayRecovered,
        ownFeeGatewayCents: money.gatewayHucha + money.gatewaySponsor,
        coveredOverGoalGatewayCents: money.coveredOverGoalGateway
      },
      sunkCostsCents: sunkCostsOf(money),
      penaltiesCents: money.penalties,
      breachRevenueCents: money.breachCommission + money.penalties,
      breachWriteOffsCents: money.breachWriteOffs,
      selfBoostArmed: initiative.selfBoostArmedAt !== null,
      selfBoostCents: initiative.selfBoostCents,
      korumCancelled: korumCancelledOf(initiative, korumCancelledIds),
      forgivenDebtCents: money.debtForgiven,
      forgivenSunkCents: money.debtForgivenSunk,
      voucherSale,
      suspended: initiative.suspensions.length > 0 || initiative.organization.suspensions.length > 0
    });
  }

  return {
    organizations: organizations.map(
      (organization): BiOrganizationFacts => ({
        id: organization.id,
        slug: organization.slug,
        name: organization.name,
        province: organization.province,
        health: organization.health,
        medalRank: organization.medalRank,
        completedThisYear: organization.completedThisYear,
        completedHistorical: organization.completedHistorical,
        activeSponsorsCount: organization.activeSponsorsCount,
        historicalSponsorsCount: organization.historicalSponsorsCount
      })
    ),
    initiatives: facts,
    truncated,
    ledgerBalancesByOrganization: balances
  };
}
