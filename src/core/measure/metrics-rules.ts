import { calendarDaysBetween } from '@/core/finance/entity-debt-rules';

/**
 * Reglas puras de la pantalla «Medición» de la consola (Sprint 5.26, P19; R-34 y R-36). El servicio lee la base de datos y aquí se decide qué cuenta como qué:
 * el periodo, los porcentajes (en puntos básicos, sin decimales de más), la mediana y las dos listas de atención. Ninguna cifra sale de la analítica externa.
 */

export const METRIC_PERIODS = ['30', '90', '365', 'all'] as const;
export type MetricPeriod = (typeof METRIC_PERIODS)[number];
export const DEFAULT_PERIOD: MetricPeriod = '90';

/** El periodo pedido en `?periodo=`; cualquier otra cosa, el de 90 días. */
export function parsePeriod(raw: string | undefined): MetricPeriod {
  return METRIC_PERIODS.find((period) => period === raw) ?? DEFAULT_PERIOD;
}

/** Desde cuándo se cuenta, o `null` para «todo». */
export function periodStart(period: MetricPeriod, now: Date): Date | null {
  return period === 'all' ? null : new Date(now.getTime() - Number(period) * 86_400_000);
}

/** Porcentaje en puntos básicos (3500 = 35 %), o `null` si no hay nada con lo que compararlo: «sin datos» no es un 0 %. */
export function bpsOf(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part * 10_000) / whole) : null;
}

/**
 * De abrir el pago a pagar. Si hay más pagos que pagos abiertos medidos (los pagos son anteriores a los contadores, o de navegadores automáticos que no se cuentan), la
 * comparación no es fiable y no se da: una cifra por encima del 100 % que además «cumple la meta» confundiría.
 */
export function conversionBps(payments: number, opens: number): number | null {
  return payments > opens ? null : bpsOf(payments, opens);
}

/** La mediana de una lista de números, o `null` si está vacía. Con un número par de valores, la media de los dos centrales. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const high = sorted[middle];
  const low = sorted[middle - 1];
  if (high === undefined) return null;
  return sorted.length % 2 === 1 || low === undefined ? high : (low + high) / 2;
}

/** Entidad sin actividad: ni publicó ni recibió un pago en los últimos 60 días (R-34). */
export const INACTIVE_DAYS = 60;
/** Cuántas filas enseña cada lista de atención, para que la pantalla no se haga interminable. */
export const ATTENTION_LIST_MAX = 25;

export interface ActivityInput {
  createdAt: Date;
  /** Lo último que publicó o cobró, o `null` si nunca lo hizo. */
  lastActivityAt: Date | null;
}

/**
 * ¿Lleva la entidad 60 días sin actividad? Una entidad dada de alta hace menos de 60 días todavía no puede estarlo (su aviso es el de «sin primera campaña», 5.25d), y
 * una que nunca hizo nada cuenta desde su alta.
 */
export function isInactive(entity: ActivityInput, now: Date): boolean {
  if (calendarDaysBetween(entity.createdAt, now) <= INACTIVE_DAYS) return false;
  return calendarDaysBetween(entity.lastActivityAt ?? entity.createdAt, now) > INACTIVE_DAYS;
}

/**
 * Qué cuenta como cada hito de una entidad. Los comparten el embudo de «Medición» (consola) y «Vuestro camino en KORUM» (panel, Sprint 5.27a, decisión 268), para que no
 * se contradigan: publicada es toda iniciativa que salió de borrador y no se canceló antes de recaudar; pagada, toda aportación cobrada (aunque luego se devolviera); conseguida,
 * la que llegó a su meta (o se cerró con ventas); y liquidada, una liquidación ya enviada.
 */
export const ENTITY_PUBLISHED_STATUSES = ['FUNDRAISING', 'GOAL_REACHED', 'CLOSED', 'EXPIRED', 'RESIZE_VOTING', 'REFUNDING', 'REFUNDED'] as const;
export const ENTITY_REACHED_STATUSES = ['GOAL_REACHED', 'CLOSED'] as const;
export const ENTITY_PAID_STATUSES = ['COMPLETED', 'REFUND_PENDING', 'REFUNDED', 'CHARGEBACK'] as const;

/** Las siete etapas del embudo de las entidades, en el orden en que se recorren. */
export const ENTITY_FUNNEL_STAGES = ['REGISTERED', 'DOCUMENTS_SENT', 'VERIFIED', 'PUBLISHED', 'FIRST_PAYMENT', 'FIRST_GOAL', 'FIRST_PAYOUT'] as const;
export type EntityFunnelStage = (typeof ENTITY_FUNNEL_STAGES)[number];

export interface EntityProgress {
  documentsSent: boolean;
  verified: boolean;
  published: boolean;
  paid: boolean;
  goalReached: boolean;
  paidOut: boolean;
}

/**
 * Cuántas entidades de un grupo llegaron a cada etapa. Cada etapa cuenta solo a quien pasó por las anteriores (una entidad con la primera liquidación pero sin
 * documentos marcados, por un dato antiguo, no infla las etapas del medio): así el embudo nunca sube de una etapa a la siguiente.
 */
export function entityFunnel(entities: readonly EntityProgress[]): Record<EntityFunnelStage, number> {
  const counts: Record<EntityFunnelStage, number> = { REGISTERED: 0, DOCUMENTS_SENT: 0, VERIFIED: 0, PUBLISHED: 0, FIRST_PAYMENT: 0, FIRST_GOAL: 0, FIRST_PAYOUT: 0 };
  for (const entity of entities) {
    const reached = [true, entity.documentsSent, entity.verified, entity.published, entity.paid, entity.goalReached, entity.paidOut];
    reached.every((passed, index) => {
      if (!passed) return false;
      const stage = ENTITY_FUNNEL_STAGES[index];
      if (stage) counts[stage] += 1;
      return true;
    });
  }
  return counts;
}

/**
 * La activación de la aportación voluntaria (R-36): de las donaciones pagadas (sin Mi Hucha, que no la lleva), cuántas la dejaron marcada. `null` si no hubo ninguna.
 * El caso de negocio supuso un 75 % ([`ASSUMED_ACTIVATION_BPS`](./funnel-rules.ts)); aquí se compara con lo real.
 */
export function activationBps(withGuarantee: number, donations: number): number | null {
  return bpsOf(withGuarantee, donations);
}
