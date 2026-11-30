import { raiseAlert, resolveAlertsNotIn } from '@/core/jobs/ops-alerts';
import { autoDeliveryOrder } from '@/core/payouts/auto-delivery-rules';
import type { Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import type { PaymentProvider } from '@/services/payments/payment-provider';

/**
 * La pasada diaria de la entrega automática (Sprint 5.19a2), común a las campañas (`auto-delivery.ts`) y al Fondo de actividades
 * (`activity-fund-auto-delivery.ts`): el orden, el tiempo tasado, el recuento y las alertas se deciden aquí una sola vez; cada una pone solo a quién le toca y
 * cómo se entrega.
 *
 * - **Todas, cada una por separado:** lo que falla en una se informa y no deja sin tratar a las demás.
 * - **Antes lo que antes vence** (`autoDeliveryOrder`): delante, lo bloqueado que está en sus últimos días; después lo nuevo, por antigüedad; al final, el
 *   resto de lo bloqueado, rotando. Una bloqueada para siempre nunca tapona a las que sí pueden salir.
 * - **Con tiempo tasado:** pasado `stopAt` no se empieza ninguna más ni se envía otro reparto a PAYCOMET (lo aprobado y sin terminar lo reanuda la siguiente
 *   pasada); lo que quede sin empezar, como es lo más antiguo de lo nuevo, va por delante al día siguiente.
 * - **Alertas:** la que no puede salir abre (o mantiene) su alerta crítica `AUTO_DELIVERY_BLOCKED`, sin datos personales. Solo si se miraron todas se cierran
 *   las que ya no siguen bloqueadas: con la lista a medias se cerrarían alertas vigentes.
 */

export interface AutoDeliveryDeps {
  /** `DATA_HMAC_SECRET`: para comprobar las firmas de una liquidación que ya las tiene todas, que sale como firmada. */
  secret: string;
}

export interface AutoDeliveryRun {
  /** Entregadas sin firmas y ya enviadas. */
  delivered: number;
  /** Tenían sus firmas completas: aprobadas y enviadas como firmadas. */
  signed: number;
  /** Aprobadas con el envío sin terminar: lo reanuda la tarea diaria. */
  pending: number;
  blocked: number;
  errors: number;
  /** Les tocaba (o no dio tiempo a mirarlo) y no se empezaron en esta pasada: siguen en la siguiente, antes lo que antes vence. */
  deferred: number;
}

export const emptyAutoDeliveryRun = (): AutoDeliveryRun => ({ delivered: 0, signed: 0, pending: 0, blocked: 0, errors: 0, deferred: 0 });

/** Lo que la pasada necesita saber de cada entrega; las de campaña y las del Fondo añaden lo suyo. */
export type AutoDeliveryOutcome = { status: 'NOT_DUE' } | { status: 'BLOCKED'; reason: string; dueAt: Date } | { status: 'EXECUTED' | 'FAILED' | 'NEEDS_REVIEW'; automatic: boolean };

export interface AutoDeliveryQueue<T> {
  /** Todo aquello a lo que puede tocarle hoy (el filtro barato): la comprobación de verdad la hace `deliver`, con sus filas bloqueadas. */
  items: readonly T[];
  /** Prefijo de las claves de sus alertas (`…:initiative:` o `…:fund:`): cada pasada abre y cierra solo las suyas. */
  alertPrefix: string;
  idOf: (item: T) => string | number;
  organizationIdOf: (item: T) => string;
  /** Desde cuándo le toca, para ordenar la pasada (basta una aproximación: de lo ya bloqueado manda la fecha exacta de su alerta). */
  dueOf: (item: T) => Date | null;
  targetType: 'Initiative' | 'Organization';
  /** Etiqueta del fallo inesperado en el registro de errores. */
  stage: string;
  provider: () => Promise<PaymentProvider>;
  deliver: (provider: PaymentProvider, item: T) => Promise<AutoDeliveryOutcome>;
  stopAt?: number | undefined;
}

/** La fecha desde la que le toca, tal como la guardó la alerta al abrirse (`detail.dueAt`). */
function alertDueAt(detail: unknown): Date | null {
  const raw = typeof detail === 'object' && detail !== null ? (detail as { dueAt?: unknown }).dueAt : null;
  const parsed = typeof raw === 'string' ? new Date(raw) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

export async function runAutoDeliveryQueue<T>(db: Db, now: Date, options: AutoDeliveryQueue<T>): Promise<AutoDeliveryRun> {
  const result = emptyAutoDeliveryRun();
  const keyOf = (item: T) => `${options.alertPrefix}${options.idOf(item)}`;
  const open = await db.opsAlert.findMany({ where: { type: 'AUTO_DELIVERY_BLOCKED', status: 'OPEN', dedupeKey: { startsWith: options.alertPrefix } }, select: { dedupeKey: true, lastSeenAt: true, detailJson: true } });
  const queue = autoDeliveryOrder(options.items, keyOf, options.dueOf, open.map((alert) => ({ dedupeKey: alert.dedupeKey, lastSeenAt: alert.lastSeenAt, dueAt: alertDueAt(alert.detailJson) })), now);
  const active: string[] = [];
  const block = async (item: T, reason: string, dueAt: Date | null) => {
    active.push(keyOf(item));
    await raiseAlert(db, { type: 'AUTO_DELIVERY_BLOCKED', severity: 'CRITICAL', dedupeKey: keyOf(item), organizationId: options.organizationIdOf(item), targetType: options.targetType, targetId: String(options.idOf(item)), detail: { reason, dueAt: dueAt?.toISOString() ?? null } }, now);
  };
  if (queue.length > 0) {
    const provider = await options.provider();
    for (const [index, item] of queue.entries()) {
      if (options.stopAt !== undefined && Date.now() > options.stopAt) {
        result.deferred = queue.length - index;
        break;
      }
      try {
        const outcome = await options.deliver(provider, item);
        if (outcome.status === 'NOT_DUE') continue;
        if (outcome.status === 'BLOCKED') {
          result.blocked += 1;
          await block(item, outcome.reason, outcome.dueAt);
        } else if (outcome.status !== 'EXECUTED') result.pending += 1;
        else if (outcome.automatic) result.delivered += 1;
        else result.signed += 1;
      } catch (error) {
        // Un fallo inesperado al prepararla tampoco deja salir nada: la consola lo ve igual y mañana se reintenta.
        result.errors += 1;
        reportError(error, { stage: options.stage, target: String(options.idOf(item)) });
        await block(item, 'UNEXPECTED', null);
      }
    }
  }
  if (result.deferred === 0) await resolveAlertsNotIn(db, 'AUTO_DELIVERY_BLOCKED', active, now, options.alertPrefix);
  return result;
}
