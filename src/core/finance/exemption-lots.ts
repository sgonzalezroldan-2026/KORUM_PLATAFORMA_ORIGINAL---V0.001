import type { Db } from '@/lib/db';
import { allocateFromLots, assertValidityMonths, courseExemptionStart, EXEMPTION_KINDS, EXEMPTION_VALIDITY_MONTHS_DEFAULT, exemptionExpiresAt, type ExemptionKind, usableLots, zeroByKind } from './exemption-rules';

/**
 * Partes de la exención sin comisión en la base de datos (Sprint 5.18a2, decisión 135): caducarlas, gastarlas, devolverlas y concederlas. Las reglas están en
 * `exemption-rules.ts`. **Toda escritura en las partes la hace quien tiene bloqueada la fila de la entidad** (`lockOrganizationRow` o una escritura en ella dentro
 * de la misma transacción), el mismo bloqueo que la reserva de cupos: dos operaciones nunca gastan ni devuelven la misma parte a la vez.
 *
 * Las cachés de la entidad (`exemptRemainingCents`, `medalGrantAvailableCents`) son la suma de lo que queda de sus partes vigentes del curso. **Si no coinciden**
 * (datos de antes de este sprint, o una entidad creada fuera del alta), `syncExemptionLots` las iguala sin crear exención: el importe lo manda la caché, como hasta
 * ahora, y las partes ponen las fechas. Lo que la caché tiene de más pasa a una parte `BALANCE` que empieza a contar ese día; lo que tiene de menos se descuenta de
 * las partes en su orden de uso. Con el alta, la renovación y la subida de medalla creando siempre su parte, en producción no ocurre.
 *
 * **Exención por recomendación (Sprint 5.25e):** su caché (`referralExemptRemainingCents`) nació con sus partes, así que en ella **mandan las partes**: la cuadratura
 * nunca crea una parte `REFERRAL` ni recorta una; solo iguala la caché a lo que queda de ellas.
 */

export type LotRow = {
  id: number;
  kind: ExemptionKind;
  period: string | null;
  grantedCents: number;
  remainingCents: number;
  startsAt: Date;
  expiresAt: Date;
};

const LOT_SELECT = { id: true, kind: true, period: true, grantedCents: true, remainingCents: true, startsAt: true, expiresAt: true } as const;
const KINDS = EXEMPTION_KINDS;
const ORG_CACHE = { quotaPeriod: true, exemptRemainingCents: true, medalGrantAvailableCents: true, referralExemptRemainingCents: true } as const;
const MAX_LOCK_ATTEMPTS = 5;

export class ExemptionLotsConcurrencyError extends Error {
  constructor(organizationId: string) {
    super(`La entidad ${organizationId} cambia a la vez en otra operación; vuelve a intentarlo.`);
    this.name = 'ExemptionLotsConcurrencyError';
  }
}

const samePeriod = (a: string | null, b: string | null) => (a ?? null) === (b ?? null);

/**
 * Bloquea la fila de la entidad sin cambiar su fecha de modificación (la del mapa del sitio): escribe la misma `updatedAt` que leyó. Dentro de una transacción.
 */
export async function lockOrganizationRow(tx: Db, organizationId: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    const { updatedAt } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { updatedAt: true } });
    const { count } = await tx.organization.updateMany({ where: { id: organizationId, updatedAt }, data: { updatedAt } });
    if (count === 1) return;
  }
  throw new ExemptionLotsConcurrencyError(organizationId);
}

/** Meses de validez vigentes en el motor de reglas (lo ya concedido conserva su plazo). */
export async function validityMonths(db: Db): Promise<number> {
  const config = await db.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: { exemptionValidityMonths: true } });
  return assertValidityMonths(config?.exemptionValidityMonths ?? EXEMPTION_VALIDITY_MONTHS_DEFAULT);
}

/** Partes vigentes del curso de la entidad con algo por gastar, en su orden de uso. Solo lee. */
export async function liveExemptionLots(db: Db, organizationId: string, period: string | null, now: Date): Promise<LotRow[]> {
  const lots = await db.exemptionLot.findMany({ where: { organizationId, period, expiredAt: null, remainingCents: { gt: 0 }, expiresAt: { gt: now } }, select: LOT_SELECT });
  return usableLots(lots, now);
}

/** `true` si la entidad tiene partes vencidas sin cerrar o cachés que no cuadran con sus partes: solo entonces hace falta escribir. */
async function needsSync(db: Db, organizationId: string, now: Date): Promise<boolean> {
  const [org, due] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: ORG_CACHE }),
    db.exemptionLot.count({ where: { organizationId, expiredAt: null, expiresAt: { lte: now } } })
  ]);
  if (due > 0) return true;
  const sums = await db.exemptionLot.groupBy({ by: ['kind'], where: { organizationId, period: org.quotaPeriod, expiredAt: null }, _sum: { remainingCents: true } });
  const sumOf = (kind: ExemptionKind) => sums.find((row) => row.kind === kind)?._sum.remainingCents ?? 0;
  return sumOf('DEFAULT') !== org.exemptRemainingCents || sumOf('MEDAL') !== org.medalGrantAvailableCents || sumOf('REFERRAL') !== org.referralExemptRemainingCents;
}

export interface SyncResult {
  expired: Array<{ lotId: number; kind: ExemptionKind; cents: number }>;
}

/**
 * Cierra las partes vencidas (lo que quedaba se pierde y se descuenta de la caché, con auditoría `exemption.expired`) y deja las cachés cuadradas con las partes
 * vigentes del curso. Solo escribe si hace falta, y entonces bloquea la fila de la entidad. Idempotente.
 */
export async function syncExemptionLots(tx: Db, organizationId: string, now: Date): Promise<SyncResult> {
  if (!(await needsSync(tx, organizationId, now))) return { expired: [] };
  await lockOrganizationRow(tx, organizationId);
  const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: ORG_CACHE });
  const open = await tx.exemptionLot.findMany({ where: { organizationId, expiredAt: null }, select: LOT_SELECT });

  // 1. Las vencidas (y las de cursos pasados que siguieran abiertas): a 0, con lo perdido en `expiredCents`.
  const expired: SyncResult['expired'] = [];
  const cache: Record<ExemptionKind, number> = { DEFAULT: org.exemptRemainingCents, MEDAL: org.medalGrantAvailableCents, REFERRAL: org.referralExemptRemainingCents };
  for (const lot of open) {
    const current = samePeriod(lot.period, org.quotaPeriod);
    if (current && now.getTime() < lot.expiresAt.getTime()) continue;
    await tx.exemptionLot.update({ where: { id: lot.id }, data: { expiredAt: now, expiredCents: lot.remainingCents, remainingCents: 0 } });
    if (current) cache[lot.kind] = Math.max(0, cache[lot.kind] - lot.remainingCents);
    if (lot.remainingCents > 0) {
      expired.push({ lotId: lot.id, kind: lot.kind, cents: lot.remainingCents });
      await tx.auditLog.create({
        data: { actorType: 'SYSTEM', organizationId, action: 'exemption.expired', targetType: 'Organization', targetId: organizationId, metadataJson: { lotId: lot.id, kind: lot.kind, cents: lot.remainingCents, period: lot.period, expiresAt: lot.expiresAt.toISOString(), courseEnded: !current } }
      });
    }
  }

  // 2. Cachés y partes vigentes del curso, cuadradas: el importe lo manda la caché; las fechas, las partes.
  const live = open.filter((lot) => samePeriod(lot.period, org.quotaPeriod) && now.getTime() < lot.expiresAt.getTime());
  let months: number | null = null;
  for (const kind of KINDS) {
    const lots = usableLots(
      live.filter((lot) => lot.kind === kind),
      now
    );
    const tracked = lots.reduce((sum, lot) => sum + lot.remainingCents, 0);
    if (kind === 'REFERRAL') {
      // Las partes mandan: nunca nace exención por recomendación de una caché, ni se recorta una parte concedida.
      cache[kind] = tracked;
    } else if (cache[kind] > tracked) {
      months ??= await validityMonths(tx);
      const cents = cache[kind] - tracked;
      const lot = await tx.exemptionLot.create({ data: { organizationId, kind, source: 'BALANCE', period: org.quotaPeriod, grantedCents: cents, remainingCents: cents, startsAt: now, expiresAt: exemptionExpiresAt(now, months) }, select: { id: true } });
      await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId, action: 'exemption.balance_tracked', targetType: 'Organization', targetId: organizationId, metadataJson: { lotId: lot.id, kind, cents, period: org.quotaPeriod } } });
    } else if (cache[kind] < tracked) {
      let excess = tracked - cache[kind];
      for (const lot of lots) {
        if (excess === 0) break;
        const take = Math.min(excess, lot.remainingCents);
        await tx.exemptionLot.update({ where: { id: lot.id }, data: { remainingCents: lot.remainingCents - take } });
        excess -= take;
      }
    }
  }
  if (cache.DEFAULT !== org.exemptRemainingCents || cache.MEDAL !== org.medalGrantAvailableCents || cache.REFERRAL !== org.referralExemptRemainingCents) {
    await tx.organization.update({ where: { id: organizationId }, data: { exemptRemainingCents: cache.DEFAULT, medalGrantAvailableCents: cache.MEDAL, referralExemptRemainingCents: cache.REFERRAL } });
  }
  return { expired };
}

/**
 * Gasta de las partes vigentes del curso lo que reserva una campaña, primero lo que antes caduca, y anota cada uso. Quien llama tiene bloqueada la entidad, acaba
 * de pasar `syncExemptionLots` y ya descontó las cachés.
 */
export async function consumeExemptionLots(tx: Db, organizationId: string, period: string | null, initiativeId: number, amounts: Record<ExemptionKind, number>, now: Date): Promise<void> {
  if (KINDS.every((kind) => amounts[kind] === 0)) return;
  const lots = await liveExemptionLots(tx, organizationId, period, now);
  // El reparto entero antes de escribir nada: si no alcanza, falla aquí (`RangeError`) sin tocar ninguna parte.
  const picks = KINDS.flatMap((kind) => allocateFromLots(lots, kind, amounts[kind], now));
  const applied: Array<{ lotId: number; amountCents: number; useId: number | null }> = [];
  try {
    for (const pick of picks) {
      const { count } = await tx.exemptionLot.updateMany({ where: { id: pick.lot.id, expiredAt: null, remainingCents: { gte: pick.amountCents } }, data: { remainingCents: { decrement: pick.amountCents } } });
      if (count !== 1) throw new ExemptionLotsConcurrencyError(organizationId);
      const step: { lotId: number; amountCents: number; useId: number | null } = { lotId: pick.lot.id, amountCents: pick.amountCents, useId: null };
      applied.push(step);
      step.useId = (await tx.exemptionLotUse.create({ data: { lotId: pick.lot.id, initiativeId, amountCents: pick.amountCents, createdAt: now }, select: { id: true } })).id;
    }
  } catch (error) {
    // Todo o nada (auditoría financiera del 5.18a2, H8): lo ya restado vuelve a su parte y los usos ya anotados se borran antes de dejar pasar el error.
    for (const step of applied.reverse()) {
      if (step.useId !== null) await tx.exemptionLotUse.deleteMany({ where: { id: step.useId } });
      await tx.exemptionLot.update({ where: { id: step.lotId }, data: { remainingCents: { increment: step.amountCents } } });
    }
    throw error;
  }
}

/**
 * Devuelve a sus partes lo que reservó una campaña cancelada o devuelta (decisión 135): **cada parte, solo si aún vale** y es del curso de la entidad; nunca más de
 * lo concedido. Una reserva de antes de este sprint sin usos anotados vuelve a la parte vigente de su tipo que más tarde caduca (si la hay). Devuelve lo abonado por
 * tipo, para la caché. Quien llama tiene bloqueada la entidad.
 */
export async function releaseExemptionLots(
  tx: Db,
  organizationId: string,
  initiativeId: number,
  reserved: { period: string | null; reservedAt: Date | null } & Record<ExemptionKind, number>,
  now: Date
): Promise<Record<ExemptionKind, number>> {
  const credited = zeroByKind();
  const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { quotaPeriod: true } });
  const uses = await tx.exemptionLotUse.findMany({ where: { initiativeId, releasedAt: null }, select: { id: true, amountCents: true, lot: { select: LOT_SELECT } } });
  const alive = (lot: LotRow) => samePeriod(lot.period, org.quotaPeriod) && samePeriod(lot.period, reserved.period) && now.getTime() < lot.expiresAt.getTime();

  for (const use of uses) {
    const fresh = await tx.exemptionLot.findUniqueOrThrow({ where: { id: use.lot.id }, select: { ...LOT_SELECT, expiredAt: true } });
    const back = fresh.expiredAt === null && alive(fresh) ? Math.min(use.amountCents, fresh.grantedCents - fresh.remainingCents) : 0;
    if (back > 0) await tx.exemptionLot.update({ where: { id: fresh.id }, data: { remainingCents: { increment: back } } });
    await tx.exemptionLotUse.update({ where: { id: use.id }, data: { releasedAt: now, creditedCents: back } });
    credited[fresh.kind] += back;
  }

  // Reserva sin usos anotados (de antes de este sprint, o de datos creados fuera de la reserva): su importe salió de la caché, que es la que manda en el importe. Vuelve a
  // la parte vigente de su tipo que más tarde caduca, que crece lo que haga falta; si el tipo nunca se siguió por partes en el curso, nace una parte `BALANCE` desde hoy;
  // si sus partes del curso ya caducaron, no vuelve (decisión 135).
  if (uses.length === 0) {
    // La exención por recomendación nació siempre con sus usos anotados: no tiene reservas antiguas que recolocar.
    for (const kind of ['DEFAULT', 'MEDAL'] as const) {
      if (reserved[kind] <= 0 || !samePeriod(reserved.period, org.quotaPeriod)) continue;
      const back = reserved[kind];
      // Solo a una parte que ya existía al reservar: una concedida después (la de una subida, o un saldo `BALANCE` cuadrado otro día) no puede recibir lo de una que ya
      // caducó (auditoría financiera, H4 y H9). La única excepción es el saldo `BALANCE` que la cuadratura de esta misma devolución acaba de crear (`startsAt` = ahora):
      // es el saldo que la entidad ya tenía sin seguir por partes, del que salió esta reserva.
      const candidates = await tx.exemptionLot.findMany({ where: { organizationId, period: org.quotaPeriod, kind, expiredAt: null, expiresAt: { gt: now } }, select: { ...LOT_SELECT, source: true }, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }] });
      const target = candidates.filter((lot) => reserved.reservedAt === null || lot.startsAt.getTime() <= reserved.reservedAt.getTime() || (lot.source === 'BALANCE' && lot.startsAt.getTime() === now.getTime())).at(-1);
      if (target) {
        await tx.exemptionLot.update({ where: { id: target.id }, data: { remainingCents: target.remainingCents + back, grantedCents: Math.max(target.grantedCents, target.remainingCents + back) } });
      } else if ((await tx.exemptionLot.count({ where: { organizationId, period: org.quotaPeriod, kind } })) === 0) {
        await tx.exemptionLot.create({ data: { organizationId, kind, source: 'BALANCE', period: org.quotaPeriod, grantedCents: back, remainingCents: back, startsAt: now, expiresAt: exemptionExpiresAt(now, await validityMonths(tx)) } });
      } else {
        continue;
      }
      credited[kind] += back;
    }
  }
  return credited;
}

/** Partes vigentes de un tipo, también las ya gastadas del todo (para devolverles una reserva), de la que antes caduca a la que más tarde. */
async function liveExemptionLotsAnyBalance(db: Db, organizationId: string, period: string | null, kind: ExemptionKind, now: Date): Promise<LotRow[]> {
  return db.exemptionLot.findMany({ where: { organizationId, period, kind, expiredAt: null, expiresAt: { gt: now } }, select: LOT_SELECT, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }] });
}

/**
 * Concede una parte nueva (alta, renovación del curso, subida de medalla o recomendación) con su plazo. No toca la caché: quien llama la ajusta en la misma transacción. Devuelve
 * la parte, o `null` si el importe es 0.
 */
export async function grantExemptionLot(
  tx: Db,
  input: {
    organizationId: string;
    kind: ExemptionKind;
    source: 'COURSE_RENEWAL' | 'ENTITY_SIGNUP' | 'MEDAL_LEVEL_UP' | 'REFERRAL';
    period: string | null;
    cents: number;
    startsAt: Date;
    months: number;
    /** Caducidad ya calculada (la recomendación no pasa del final del curso); sin ella, `months` desde `startsAt`. */
    expiresAt?: Date;
  }
): Promise<LotRow | null> {
  if (!Number.isSafeInteger(input.cents) || input.cents < 0) throw new RangeError(`Exención no válida: ${String(input.cents)}`);
  if (input.cents === 0) return null;
  return tx.exemptionLot.create({
    data: { organizationId: input.organizationId, kind: input.kind, source: input.source, period: input.period, grantedCents: input.cents, remainingCents: input.cents, startsAt: input.startsAt, expiresAt: input.expiresAt ?? exemptionExpiresAt(input.startsAt, input.months) },
    select: LOT_SELECT
  });
}

/**
 * La consola cambia el límite del exento por defecto (global o tarifa propia) a mitad de curso: la parte vigente del curso pasa a tener `remainingCents` y su
 * concedido se mueve lo mismo. **Si ya caducó, no se resucita** (decisión 135): quien llama deja la caché en lo que ya tenía. Devuelve si había parte vigente.
 * Quien llama tiene bloqueada la entidad.
 */
export async function moveLiveDefaultLot(tx: Db, organizationId: string, period: string | null, remainingCents: number, now: Date): Promise<boolean> {
  const lots = await liveExemptionLotsAnyBalance(tx, organizationId, period, 'DEFAULT', now);
  const target = lots.at(-1);
  if (!target) return false;
  const othersCents = lots.slice(0, -1).reduce((sum, lot) => sum + lot.remainingCents, 0);
  const remaining = Math.max(0, remainingCents - othersCents);
  const spent = target.grantedCents - target.remainingCents;
  await tx.exemptionLot.update({ where: { id: target.id }, data: { remainingCents: remaining, grantedCents: spent + remaining } });
  // Con varias partes vigentes, una bajada que no cabe en la última recorta las demás en su orden de uso: al confirmar, las partes suman lo que dice la caché (H5).
  await syncExemptionLots(tx, organizationId, now);
  return true;
}

/** Situación del exento por defecto del curso de una entidad ante un cambio del límite: vigente, sin seguir por partes (datos de antes) o ya caducado. */
export type DefaultLotState = 'LIVE' | 'UNTRACKED' | 'EXPIRED';

/**
 * Antes de mover el exento por un cambio del límite en la consola: cierra las partes vencidas de esas entidades (para no mover lo que ya caducó) y dice, de cada una,
 * si su exento del curso sigue vigente. Solo una entidad `EXPIRED` se queda como está (decisión 135: no se resucita). Quien llama tiene bloqueadas esas entidades.
 */
export async function defaultLotStates(tx: Db, organizations: ReadonlyArray<{ id: string; quotaPeriod: string | null }>, now: Date): Promise<Map<string, DefaultLotState>> {
  const ids = organizations.map((organization) => organization.id);
  const due = await tx.exemptionLot.findMany({ where: { organizationId: { in: ids }, expiredAt: null, expiresAt: { lte: now } }, distinct: ['organizationId'], select: { organizationId: true } });
  for (const { organizationId } of due) await syncExemptionLots(tx, organizationId, now);
  const [lots, created, months] = await Promise.all([
    tx.exemptionLot.findMany({ where: { organizationId: { in: ids }, kind: 'DEFAULT' }, select: { organizationId: true, period: true, expiredAt: true, expiresAt: true } }),
    tx.organization.findMany({ where: { id: { in: ids } }, select: { id: true, createdAt: true } }),
    validityMonths(tx)
  ]);
  const states = new Map<string, DefaultLotState>();
  for (const organization of organizations) {
    const own = lots.filter((lot) => lot.organizationId === organization.id && samePeriod(lot.period, organization.quotaPeriod));
    const live = own.some((lot) => lot.expiredAt === null && now.getTime() < lot.expiresAt.getTime());
    if (live) states.set(organization.id, 'LIVE');
    else if (own.length > 0) states.set(organization.id, 'EXPIRED');
    else {
      // Sin parte en su curso: lo que se le dé cuenta desde el inicio del curso (o el alta), como el exento del curso. Si ese plazo ya pasó, no hay nada que mover.
      const startsAt = courseExemptionStart(organization.quotaPeriod, created.find((row) => row.id === organization.id)?.createdAt ?? null, now);
      states.set(organization.id, now.getTime() < exemptionExpiresAt(startsAt, months).getTime() ? 'UNTRACKED' : 'EXPIRED');
    }
  }
  return states;
}

/**
 * Tras un cambio del límite, una entidad `UNTRACKED` (sin parte del exento en su curso) recibe su parte con lo que tiene ahora en la caché, con el plazo del exento del
 * curso (desde el 1 de septiembre o el alta): así una subida desde 0 no estrena un plazo propio (auditoría financiera del 5.18a2, H3). Quien llama tiene bloqueada la entidad.
 */
export async function trackUntrackedDefault(tx: Db, organizationId: string, period: string | null, now: Date): Promise<void> {
  const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { exemptRemainingCents: true, createdAt: true } });
  if (org.exemptRemainingCents <= 0 || (await tx.exemptionLot.count({ where: { organizationId, period, kind: 'DEFAULT' } })) > 0) return;
  await grantExemptionLot(tx, { organizationId, kind: 'DEFAULT', source: 'COURSE_RENEWAL', period, cents: org.exemptRemainingCents, startsAt: courseExemptionStart(period, org.createdAt, now), months: await validityMonths(tx) });
}

