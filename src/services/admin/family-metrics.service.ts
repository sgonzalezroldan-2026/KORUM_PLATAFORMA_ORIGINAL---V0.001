import { medianBucket, SUPPORT_MOTIVES, type SupportMotiveName } from '@/core/measure/funnel-rules';
import { activationBps, conversionBps } from '@/core/measure/metrics-rules';
import { madridDay, madridMonth } from '@/services/measure/funnel-counter.service';
import type { Db } from '@/lib/db';

/**
 * Lo que la consola enseña del recorrido de las familias (Sprint 5.26, P19; R-28 y R-36): los contadores del recorrido, los pagos y la activación de la aportación
 * voluntaria, que salen de la base de datos, y las respuestas a «¿Qué te ha animado a aportar?». Solo totales: nadie puede averiguar aquí quién hizo qué.
 */

export interface FamilyMetrics {
  views: number;
  opens: number;
  payClicks: number;
  shares: number;
  /** Pulsaciones de «Compartir este logro» en las portadas de las entidades (Sprint 5.27b): un total, sin decir de qué entidad ni de qué hito. */
  milestoneShares: number;
  /** Pagos completados de donaciones y entradas, sin Mi Hucha (cada mes de Mi Hucha no es una decisión nueva de pagar). */
  payments: number;
  /** Del pago abierto al pago hecho, en puntos básicos; `null` si no se abrió ninguno. */
  conversionBps: number | null;
  /** Tramo (1 a 6) en el que está la mediana del tiempo hasta pulsar «Pagar», o `null`. */
  payTimeMedianBucket: number | null;
  motives: Record<SupportMotiveName, number>;
  motivesTotal: number;
  /** Donaciones pagadas y cuántas dejaron la aportación voluntaria marcada. */
  activation: { donations: number; withGuarantee: number; bps: number | null };
}

export interface ActivationRow {
  organizationId: string;
  name: string;
  slug: string;
  donations: number;
  withGuarantee: number;
  bps: number | null;
}

/** Un pago hecho: ni pendiente ni fallido. Mi Hucha queda fuera. */
const PAID_STATUSES = ['COMPLETED', 'REFUND_PENDING', 'REFUNDED', 'CHARGEBACK'] as const;

export async function loadFamilyMetrics(db: Db, since: Date | null): Promise<{ family: FamilyMetrics; activationByEntity: ActivationRow[] }> {
  const sinceDay = since ? madridDay(since) : null;
  const dayFilter = sinceDay ? { day: { gte: sinceDay } } : {};
  const createdFilter = since ? { createdAt: { gte: since } } : {};
  const paid = { status: { in: [...PAID_STATUSES] }, walletSubscriptionId: null, ...createdFilter };

  // La conversión solo compara con los pagos hechos desde que hay contadores: los anteriores nunca pudieron abrir un pago medido y la dispararían por encima del 100 %.
  const measuredFrom = (await db.funnelCounter.aggregate({ where: { event: 'CHECKOUT_OPEN' }, _min: { day: true } }))._min.day;
  // Desde el día siguiente al primer contador: los pagos de ese día pueden ser anteriores a empezar a contar.
  const firstFullDay = measuredFrom ? new Date(measuredFrom.getTime() + 86_400_000) : null;
  const comparedFrom = firstFullDay ? (since && since > firstFullDay ? since : firstFullDay) : null;
  const afterMeasuring = comparedFrom ? { createdAt: { gte: comparedFrom } } : null;

  const [events, buckets, motiveRows, payments, donations, withGuarantee, donationsByEntity, guaranteeByEntity, paymentsMeasured, opensMeasured, milestoneShares] = await Promise.all([
    db.funnelCounter.groupBy({ by: ['event'], where: dayFilter, _sum: { count: true } }),
    db.funnelCounter.groupBy({ by: ['bucket'], where: { event: 'PAY_CLICK', ...dayFilter }, _sum: { count: true } }),
    db.motiveCounter.groupBy({ by: ['motive'], where: since ? { month: { gte: madridMonth(since) } } : {}, _sum: { count: true } }),
    db.contribution.count({ where: { ...paid, type: { in: ['DONATION', 'TICKET'] } } }),
    db.contribution.count({ where: { ...paid, type: 'DONATION' } }),
    db.contribution.count({ where: { ...paid, type: 'DONATION', guaranteeContributionCents: { gt: 0 } } }),
    db.contribution.groupBy({ by: ['organizationId'], where: { ...paid, type: 'DONATION' }, _count: { _all: true } }),
    db.contribution.groupBy({ by: ['organizationId'], where: { ...paid, type: 'DONATION', guaranteeContributionCents: { gt: 0 } }, _count: { _all: true } }),
    afterMeasuring ? db.contribution.count({ where: { ...paid, ...afterMeasuring, type: { in: ['DONATION', 'TICKET'] } } }) : Promise.resolve(0),
    // Las aperturas con el mismo límite que los pagos, para que la conversión compare lo mismo con lo mismo.
    comparedFrom ? db.funnelCounter.aggregate({ where: { event: 'CHECKOUT_OPEN', day: { gte: madridDay(comparedFrom) } }, _sum: { count: true } }) : Promise.resolve(null),
    db.milestoneShareCounter.aggregate({ where: dayFilter, _sum: { count: true } })
  ]);

  const total = (event: string): number => events.find((row) => row.event === event)?._sum.count ?? 0;
  const opens = total('CHECKOUT_OPEN');
  const bucketCounts = new Map(buckets.map((row) => [row.bucket, row._sum.count ?? 0]));
  const motives = Object.fromEntries(SUPPORT_MOTIVES.map((motive) => [motive, motiveRows.find((row) => row.motive === motive)?._sum.count ?? 0])) as Record<SupportMotiveName, number>;

  const guaranteeOf = new Map(guaranteeByEntity.map((row) => [row.organizationId, row._count._all]));
  const organizations = await db.organization.findMany({ where: { id: { in: donationsByEntity.map((row) => row.organizationId) } }, select: { id: true, name: true, slug: true } });
  const nameOf = new Map(organizations.map((organization) => [organization.id, organization]));
  const activationByEntity = donationsByEntity
    .map((row): ActivationRow => {
      const organization = nameOf.get(row.organizationId);
      const withMark = guaranteeOf.get(row.organizationId) ?? 0;
      return {
        organizationId: row.organizationId,
        name: organization?.name ?? row.organizationId,
        slug: organization?.slug ?? '',
        donations: row._count._all,
        withGuarantee: withMark,
        bps: activationBps(withMark, row._count._all)
      };
    })
    .sort((a, b) => b.donations - a.donations || a.name.localeCompare(b.name));

  return {
    family: {
      views: total('INITIATIVE_VIEW'),
      opens,
      payClicks: total('PAY_CLICK'),
      shares: total('SHARE_CLICK'),
      milestoneShares: milestoneShares._sum.count ?? 0,
      payments,
      conversionBps: conversionBps(paymentsMeasured, opensMeasured?._sum.count ?? 0),
      payTimeMedianBucket: medianBucket(bucketCounts),
      motives,
      motivesTotal: SUPPORT_MOTIVES.reduce((sum, motive) => sum + motives[motive], 0),
      activation: { donations, withGuarantee, bps: activationBps(withGuarantee, donations) }
    },
    activationByEntity
  };
}
