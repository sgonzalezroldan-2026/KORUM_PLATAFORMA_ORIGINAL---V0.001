import { inTransaction, type Db } from '@/lib/db';
import { academicYearFor } from './academic-year';
import { consumeExemptionLots, ExemptionLotsConcurrencyError, lockOrganizationRow, releaseExemptionLots, syncExemptionLots } from './exemption-lots';
import { renewOrganizationQuotas } from './quota-renewal';

export { renewOrganizationQuotas } from './quota-renewal';

/**
 * Reserva reversible de cupos de la entidad (Regla 02 §2, QA-FIN01).
 * Al publicar una campaña (`FUNDRAISING`) se descuentan de la entidad el exento por defecto y la beca de medalla que usa la
 * iniciativa, y se suma su cuota de mantenimiento al acumulado del curso. Si la campaña se cancela o se reembolsa, se
 * devuelve exactamente lo reservado (instantánea `quotaReserved*`), y solo si los cupos siguen siendo del mismo curso.
 *
 * Garantías:
 * - Atómico e idempotente (marcas `quotaReservedAt` / `quotaReleasedAt`).
 * - **Ningún error deja la iniciativa marcada sin el descuento correspondiente**, aunque quien llama capture el error y
 *   confirme su propia transacción: la marca se escribe primero (bloquea la fila de la iniciativa) y se deshace antes de
 *   lanzar cualquier error.
 * - Bloqueo optimista sobre los cupos de la entidad: dos campañas nunca se quedan el mismo cupo.
 * - **Partes con plazo (Sprint 5.18a2, decisión 135):** el exento y la beca se gastan de sus partes vigentes, primero lo que antes caduca, y cada uso queda anotado;
 *   al devolver, cada parte recupera lo suyo solo si aún vale (`exemption-lots.ts`). Antes de reservar o devolver se cierran las partes vencidas.
 * - **Exención por recomendación (Sprint 5.25e, decisión 84):** se reserva, se gasta de sus partes y se devuelve igual que la beca de medalla.
 */

export class InsufficientQuotaError extends Error {
  constructor(organizationId: string, detail: string) {
    super(`La entidad ${organizationId} no tiene cupo suficiente: ${detail}.`);
    this.name = 'InsufficientQuotaError';
  }
}

export class QuotaConcurrencyError extends Error {
  constructor(organizationId: string) {
    super(`Los cupos de la entidad ${organizationId} cambian a la vez en otra operación; vuelve a intentarlo.`);
    this.name = 'QuotaConcurrencyError';
  }
}

const isQuotaRejection = (error: unknown) => error instanceof InsufficientQuotaError || error instanceof QuotaConcurrencyError || error instanceof ExemptionLotsConcurrencyError;
/** Lo que sale de quien reserva o devuelve: un rechazo de las partes se dice como cualquier otro de concurrencia (el Estudio lo enseña como «QUOTA»). */
const asQuotaError = (error: unknown, organizationId: string) => (error instanceof ExemptionLotsConcurrencyError ? new QuotaConcurrencyError(organizationId) : error);

/** Intentos de la actualización optimista antes de rendirse ante una entidad con mucha concurrencia. */
const MAX_ATTEMPTS = 5;

const QUOTA_FIELDS = {
  organizationId: true,
  title: true,
  defaultExemptAppliedCents: true,
  medalExemptAppliedCents: true,
  referralExemptAppliedCents: true,
  maintFeeCents: true,
  quotaReservedAt: true,
  quotaReleasedAt: true,
  quotaReservedExemptCents: true,
  quotaReservedMedalCents: true,
  quotaReservedReferralCents: true,
  quotaReservedMaintCents: true,
  quotaReservedPeriod: true
} as const;

const ORG_FIELDS = {
  exemptLimitCents: true,
  exemptRemainingCents: true,
  medalGrantAvailableCents: true,
  referralExemptRemainingCents: true,
  medalRank: true,
  maintPaidCents: true,
  maintAnnualCapCents: true,
  quotaPeriod: true
} as const;

type OrgQuotas = {
  exemptLimitCents: number;
  exemptRemainingCents: number;
  medalGrantAvailableCents: number;
  referralExemptRemainingCents: number;
  medalRank: number;
  maintPaidCents: number;
  maintAnnualCapCents: number;
  quotaPeriod: string | null;
};
type QuotaTarget = { exemptRemainingCents: number; medalGrantAvailableCents: number; referralExemptRemainingCents: number; maintPaidCents: number };
/** Los cupos sin tocar (una devolución de otro curso no abona nada). */
const unchanged = (current: OrgQuotas): QuotaTarget => ({ exemptRemainingCents: current.exemptRemainingCents, medalGrantAvailableCents: current.medalGrantAvailableCents, referralExemptRemainingCents: current.referralExemptRemainingCents, maintPaidCents: current.maintPaidCents });

function assertAmount(initiativeId: number, name: string, value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`La iniciativa ${initiativeId} tiene un ${name} no válido: ${String(value)}`);
}

/**
 * Aplica `next` a los cupos de la entidad con bloqueo optimista: solo escribe si siguen valiendo lo que se leyó (en READ
 * COMMITTED, PostgreSQL vuelve a evaluar la condición tras esperar a la otra transacción). `next` puede lanzar para rechazar.
 */
async function updateOrganizationQuotas(tx: Db, organizationId: string, next: (current: OrgQuotas) => QuotaTarget): Promise<OrgQuotas> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const current = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: ORG_FIELDS });
    const target = next(current);
    const { count } = await tx.organization.updateMany({
      where: {
        id: organizationId,
        exemptRemainingCents: current.exemptRemainingCents,
        medalGrantAvailableCents: current.medalGrantAvailableCents,
        referralExemptRemainingCents: current.referralExemptRemainingCents,
        maintPaidCents: current.maintPaidCents,
        quotaPeriod: current.quotaPeriod
      },
      data: target
    });
    if (count === 1) return current;
  }
  throw new QuotaConcurrencyError(organizationId);
}

/**
 * Reserva los cupos que usa la iniciativa. Devuelve `reserved: false` si ya estaban reservados (operación repetida).
 * Si la reserva anterior se devolvió (campaña reabierta), vuelve a reservar. Lanza `InsufficientQuotaError` sin cambiar
 * nada si a la entidad ya no le queda cupo.
 */
export async function reserveInitiativeQuotas(db: Db, initiativeId: number, now: Date = new Date()): Promise<{ reserved: boolean }> {
  return inTransaction(db, async (tx) => {
    const before = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: QUOTA_FIELDS });
    if (before.quotaReservedAt && !before.quotaReleasedAt) return { reserved: false };

    const amounts = { exempt: before.defaultExemptAppliedCents, medal: before.medalExemptAppliedCents, referral: before.referralExemptAppliedCents, maint: before.maintFeeCents };
    for (const [name, value] of Object.entries(amounts)) assertAmount(initiativeId, name, value);

    // 1. Marca la iniciativa (y bloquea su fila) solo si nadie la ha reservado entre medias.
    const marked = await tx.initiative.updateMany({
      where: { id: initiativeId, quotaReservedAt: before.quotaReservedAt, quotaReleasedAt: before.quotaReleasedAt },
      data: { quotaReservedAt: new Date(), quotaReleasedAt: null, quotaReservedExemptCents: amounts.exempt, quotaReservedMedalCents: amounts.medal, quotaReservedReferralCents: amounts.referral, quotaReservedMaintCents: amounts.maint }
    });
    if (marked.count === 0) return { reserved: false };

    // 2. Descuenta de la entidad. Si no se puede, deshace la marca (su fila sigue bloqueada por nosotros) y entonces falla.
    try {
      // Si la entidad aún está en el curso anterior (la renovación diaria no ha pasado todavía), se renueva antes: de otro modo la campaña gastaría el
      // sobrante del curso viejo y la renovación posterior se lo regalaría de nuevo. Una entidad sin curso asignado se queda como está.
      // La entidad queda bloqueada desde aquí (iniciativa → entidad, el orden de siempre): nadie gasta ni devuelve sus partes hasta que confirmemos.
      await lockOrganizationRow(tx, before.organizationId);
      const { quotaPeriod } = await tx.organization.findUniqueOrThrow({ where: { id: before.organizationId }, select: { quotaPeriod: true } });
      if (quotaPeriod !== null) await renewOrganizationQuotas(tx, before.organizationId, academicYearFor(now), now, { courseStart: false });
      // Lo que caducó ya no se puede reservar (basta con publicar antes de la fecha): se cierra antes de comprobar el cupo.
      await syncExemptionLots(tx, before.organizationId, now);
      const org = await updateOrganizationQuotas(tx, before.organizationId, (current) => {
        if (current.exemptRemainingCents < amounts.exempt) {
          throw new InsufficientQuotaError(before.organizationId, `exento disponible ${current.exemptRemainingCents} < ${amounts.exempt} céntimos`);
        }
        if (current.medalGrantAvailableCents < amounts.medal) {
          throw new InsufficientQuotaError(before.organizationId, `beca de medalla disponible ${current.medalGrantAvailableCents} < ${amounts.medal} céntimos`);
        }
        if (current.referralExemptRemainingCents < amounts.referral) {
          throw new InsufficientQuotaError(before.organizationId, `exención por recomendación disponible ${current.referralExemptRemainingCents} < ${amounts.referral} céntimos`);
        }
        if (current.maintPaidCents + amounts.maint > current.maintAnnualCapCents) {
          throw new InsufficientQuotaError(before.organizationId, `el mantenimiento superaría el tope anual (${current.maintAnnualCapCents} céntimos)`);
        }
        return {
          exemptRemainingCents: current.exemptRemainingCents - amounts.exempt,
          medalGrantAvailableCents: current.medalGrantAvailableCents - amounts.medal,
          referralExemptRemainingCents: current.referralExemptRemainingCents - amounts.referral,
          maintPaidCents: current.maintPaidCents + amounts.maint
        };
      });
      try {
        await consumeExemptionLots(tx, before.organizationId, org.quotaPeriod, initiativeId, { DEFAULT: amounts.exempt, MEDAL: amounts.medal, REFERRAL: amounts.referral }, now);
      } catch (error) {
        // Con la entidad bloqueada y las cachés recién cuadradas con sus partes no debería ocurrir; si ocurre, las cachés vuelven a lo leído y se rechaza la reserva.
        if (!(error instanceof RangeError || error instanceof ExemptionLotsConcurrencyError)) throw error;
        await tx.organization.update({ where: { id: before.organizationId }, data: unchanged(org) });
        throw new QuotaConcurrencyError(before.organizationId);
      }
      await tx.initiative.update({ where: { id: initiativeId }, data: { quotaReservedPeriod: org.quotaPeriod } });
      // «Beca usada en …» de la cabecera del panel (Sprint 5.18a): la última campaña que reservó beca de medalla.
      if (amounts.medal > 0) await tx.organization.updateMany({ where: { id: before.organizationId }, data: { medalGrantUsedInTitle: before.title } });
    } catch (error) {
      // Un error de la base de datos ya aborta toda la transacción (no se puede confirmar); solo hay que deshacer a mano
      // cuando el rechazo es nuestro y la transacción sigue viva.
      if (!isQuotaRejection(error)) throw error;
      await tx.initiative.update({
        where: { id: initiativeId },
        data: {
          quotaReservedAt: before.quotaReservedAt,
          quotaReleasedAt: before.quotaReleasedAt,
          quotaReservedExemptCents: before.quotaReservedExemptCents,
          quotaReservedMedalCents: before.quotaReservedMedalCents,
          quotaReservedReferralCents: before.quotaReservedReferralCents,
          quotaReservedMaintCents: before.quotaReservedMaintCents,
          quotaReservedPeriod: before.quotaReservedPeriod
        }
      });
      throw asQuotaError(error, before.organizationId);
    }
    return { reserved: true };
  });
}

/**
 * Devuelve a la entidad los cupos reservados por una iniciativa cancelada o reembolsada (`released: false` si ya se
 * devolvieron o nunca se reservaron). Devuelve la instantánea de la reserva, no los importes actuales del presupuesto.
 * Si los cupos de la entidad ya son de otro curso (`credited: false`), la reserva se cierra sin abonar nada: el cupo de un
 * curso pasado no engorda el del nuevo. El exento nunca supera el límite anual; la beca se devuelve exactamente lo reservado, sin tope con la beca vigente del nivel (solo dentro del mismo curso).
 * **Cada parte vuelve solo si aún no ha caducado** (decisión 135): lo de una parte ya vencida se pierde, aunque la campaña se devuelva.
 */
export async function releaseInitiativeQuotas(db: Db, initiativeId: number, now: Date = new Date()): Promise<{ released: boolean; credited: boolean }> {
  return inTransaction(db, async (tx) => {
    const before = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: QUOTA_FIELDS });
    if (!before.quotaReservedAt || before.quotaReleasedAt) return { released: false, credited: false };

    const marked = await tx.initiative.updateMany({
      where: { id: initiativeId, quotaReservedAt: before.quotaReservedAt, quotaReleasedAt: null },
      data: { quotaReleasedAt: new Date() }
    });
    if (marked.count === 0) return { released: false, credited: false };

    let credited = false;
    try {
      // La entidad, bloqueada antes de tocar sus partes: si no se consigue, la marca se deshace abajo y no se ha abonado nada.
      await lockOrganizationRow(tx, before.organizationId);
    } catch (error) {
      if (isQuotaRejection(error)) await tx.initiative.update({ where: { id: initiativeId }, data: { quotaReleasedAt: null } });
      throw asQuotaError(error, before.organizationId);
    }
    await syncExemptionLots(tx, before.organizationId, now);
    const back = await releaseExemptionLots(
      tx,
      before.organizationId,
      initiativeId,
      { period: before.quotaReservedPeriod, reservedAt: before.quotaReservedAt, DEFAULT: before.quotaReservedExemptCents, MEDAL: before.quotaReservedMedalCents, REFERRAL: before.quotaReservedReferralCents },
      now
    );
    try {
      await updateOrganizationQuotas(tx, before.organizationId, (current) => {
        credited = (current.quotaPeriod ?? null) === (before.quotaReservedPeriod ?? null);
        if (!credited) return unchanged(current);
        return {
          // Vuelve lo que sus partes han recuperado (`releaseExemptionLots`): lo reservado, salvo lo de las partes ya caducadas. La beca no tiene tope con la del nivel: el
          // motor de reglas puede bajarla a mitad de curso mientras la entidad conserva la que tenía (auditoría financiera del 5.3, I3). La condición de mismo curso de
          // arriba (`quotaReservedPeriod`) ya impide abonar un cupo de otro curso.
          exemptRemainingCents: Math.min(current.exemptLimitCents, current.exemptRemainingCents + back.DEFAULT),
          medalGrantAvailableCents: current.medalGrantAvailableCents + back.MEDAL,
          // La recomendación vuelve a su parte solo si aún vale (`releaseExemptionLots`), sin tope: su importe lo fija cada parte.
          referralExemptRemainingCents: current.referralExemptRemainingCents + back.REFERRAL,
          maintPaidCents: Math.max(0, current.maintPaidCents - before.quotaReservedMaintCents)
        };
      });
    } catch (error) {
      if (isQuotaRejection(error)) await tx.initiative.update({ where: { id: initiativeId }, data: { quotaReleasedAt: null } });
      throw error;
    }
    if (credited && before.quotaReservedMedalCents > 0) await refreshMedalGrantUsedIn(tx, before.organizationId, before.quotaReservedPeriod);
    return { released: true, credited };
  });
}

/**
 * «Beca usada en …» tras devolver la beca de una campaña (Sprint 5.18a): la última campaña del mismo curso que sigue teniendo beca reservada, o nada si ya no
 * queda ninguna. Quien llama tiene bloqueada la fila de la entidad.
 */
async function refreshMedalGrantUsedIn(tx: Db, organizationId: string, period: string | null): Promise<void> {
  const holder = await tx.initiative.findFirst({
    where: { organizationId, quotaReservedAt: { not: null }, quotaReleasedAt: null, quotaReservedMedalCents: { gt: 0 }, quotaReservedPeriod: period },
    orderBy: [{ quotaReservedAt: 'desc' }, { id: 'desc' }],
    select: { title: true }
  });
  await tx.organization.updateMany({ where: { id: organizationId }, data: { medalGrantUsedInTitle: holder?.title ?? null } });
}

/**
 * Una campaña redimensionada por votación (Sprint 4.4b) cobra un mantenimiento proporcional, menor que el reservado al publicarla: la diferencia vuelve
 * al acumulado del curso de la entidad (deja hueco hasta su tope anual) y la reserva pasa a ser la nueva, así que si la campaña se reembolsara después se
 * devolvería solo lo que queda reservado. Sin reserva abierta, o con los cupos ya de otro curso, solo se ajusta la instantánea. El exento y la beca de
 * medalla no cambian: la campaña se hace y ya los usó. Quien llama tiene bloqueada la fila de la iniciativa.
 */
export async function shrinkReservedMaintenance(db: Db, initiativeId: number, newMaintCents: number): Promise<{ releasedCents: number }> {
  assertAmount(initiativeId, 'mantenimiento nuevo', newMaintCents);
  return inTransaction(db, async (tx) => {
    const before = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: QUOTA_FIELDS });
    if (!before.quotaReservedAt || before.quotaReleasedAt || newMaintCents >= before.quotaReservedMaintCents) return { releasedCents: 0 };
    const releasedCents = before.quotaReservedMaintCents - newMaintCents;
    const marked = await tx.initiative.updateMany({ where: { id: initiativeId, quotaReleasedAt: null, quotaReservedMaintCents: before.quotaReservedMaintCents }, data: { quotaReservedMaintCents: newMaintCents } });
    if (marked.count === 0) return { releasedCents: 0 };
    let credited = false;
    await updateOrganizationQuotas(tx, before.organizationId, (current) => {
      credited = (current.quotaPeriod ?? null) === (before.quotaReservedPeriod ?? null);
      const maintPaidCents = credited ? Math.max(0, current.maintPaidCents - releasedCents) : current.maintPaidCents;
      return { ...unchanged(current), maintPaidCents };
    });
    return { releasedCents: credited ? releasedCents : 0 };
  });
}
