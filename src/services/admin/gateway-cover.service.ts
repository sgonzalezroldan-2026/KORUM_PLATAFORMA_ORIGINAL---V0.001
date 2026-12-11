import { z } from 'zod';
import { invalidRuleFields } from '@/core/admin/global-rules';
import { explanationSchema } from '@/core/finance/chargeback-review-rules';
import { gatewayLineInGoal } from '@/core/finance/gateway-cover-rules';
import { withoutVat } from '@/core/finance/vat';
import { notifySigners } from '@/core/jobs/notify';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { auditWho } from './global-rules.service';

/**
 * «KORUM cubre la pasarela» (Sprint 5.20a2, decisión 174): el Super-Admin decide, campaña a campaña, que KORUM pague el coste de PAYCOMET de una campaña con
 * presupuesto ya publicada. La meta y las cuatro líneas del desglose público no cambian; al liquidar, KORUM no retiene la línea de la pasarela (la recibe la entidad) y paga a PAYCOMET.
 *
 * - **Cuándo:** solo en una campaña con presupuesto recaudando o conseguida y sin liquidación pedida; se puede quitar hasta entonces. Nunca en una campaña rehecha
 *   por votación (`RESIZED`): sus líneas se repartieron con la marca que tenía al cerrarse la votación, y cambiarla descuadraría lo que dice su ficha. La base de datos lo vuelve a
 *   comprobar (`Initiative_gateway_terms_locked`) y exige la marca con su fecha (`Initiative_gateway_covered_check`). Ni en una campaña con la línea de la pasarela
 *   fuera de su meta (`LINE_OUTSIDE_GOAL`, `gatewayLineInGoal`): las publicadas antes con «KORUM asume la pasarela» del modelo anterior, que KORUM sigue pagando.
 *   Ni en una campaña que KORUM completó al cerrar con la bonificación del Auto-Impulso (`SELF_BOOST_APPLIED`, Sprint 5.21): su tope (decisión 81) dependía de
 *   quién pagaba la pasarela; la base de datos tampoco lo deja (`Initiative_self_boost_guard`).
 * - **Cómo:** con el segundo factor reciente, una explicación (de 20 a 2.000 caracteres, sin datos personales ni enlaces: llega a la entidad por email) y la marca
 *   que la persona tenía en pantalla (`STALE` si otra la cambió). Queda en la auditoría y quienes firman reciben el aviso (`gateway.covered`, `gateway.uncovered`).
 *   El motivo se guarda además en una fila solo de KORUM (`initiative.gateway_cover_internal`, como en el 5.19c): el email se purga con sus plazos y una entidad
 *   sin nadie que firme no lo recibe, pero la decisión tiene que conservar su porqué.
 * - **Qué cuenta el BI:** es un coste que KORUM asume a propósito: cuenta en la pasarela asumida y en el neto, pero no enciende el 🚨.
 */

export const gatewayCoverInputSchema = z
  .object({ initiativeId: z.number().int().positive().max(2_147_483_647), cover: z.boolean(), expectedCovered: z.boolean(), note: explanationSchema })
  .strict();

export type GatewayCoverRejection = 'INVALID' | 'NOT_FOUND' | 'NOT_BUDGET' | 'NOT_OPEN' | 'RESIZED' | 'LINE_OUTSIDE_GOAL' | 'PAYOUT_REQUESTED' | 'SELF_BOOST_APPLIED' | 'STALE';

export class GatewayCoverError extends Error {
  constructor(
    readonly reason: GatewayCoverRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede cambiar quién paga la pasarela de la campaña: ${reason}.`);
    this.name = 'GatewayCoverError';
  }
}

const OPEN_STATUSES = new Set(['FUNDRAISING', 'GOAL_REACHED']);

/** La parte de la línea de la pasarela que es coste de PAYCOMET (sin el IVA encima de las campañas nuevas, decisión 173): lo que KORUM asume. */
export const coveredGatewayCostCents = (initiative: { gatewayFeeCents: number; gatewayVatOnTop: boolean }): number =>
  initiative.gatewayVatOnTop ? withoutVat(initiative.gatewayFeeCents) : initiative.gatewayFeeCents;

/** Pone o quita la marca. Devuelve si cambió algo. */
export async function setGatewayCover(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'initiative.gateway_cover', now);
  const parsed = gatewayCoverInputSchema.safeParse(raw);
  if (!parsed.success) throw new GatewayCoverError('INVALID', invalidRuleFields(parsed.error));
  const { initiativeId, cover, expectedCovered, note } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'initiative.gateway_cover', now);
    // Primero se bloquea la campaña: pedir la liquidación (o la entrega automática) bloquea esta misma fila, así que las dos cosas nunca se cruzan.
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId }, data: { updatedAt: now } });
    if (count !== 1) throw new GatewayCoverError('NOT_FOUND');
    const initiative = await tx.initiative.findUniqueOrThrow({
      where: { id: initiativeId },
      select: { organizationId: true, title: true, format: true, ticketSubtype: true, status: true, absorbsGatewayCostByKorum: true, gatewayFeeCents: true, gatewayVatOnTop: true, goalCents: true, costMatCents: true, costInstCents: true, contingencyBps: true, bracketFeeCents: true, maintFeeCents: true, selfBoostCents: true, resizePoll: { select: { status: true } } }
    });
    if (initiative.format !== 'BUDGET' || initiative.ticketSubtype !== null) throw new GatewayCoverError('NOT_BUDGET');
    if (!OPEN_STATUSES.has(initiative.status)) throw new GatewayCoverError('NOT_OPEN');
    if (initiative.resizePoll?.status === 'CLOSED_APPROVED') throw new GatewayCoverError('RESIZED');
    if (initiative.absorbsGatewayCostByKorum !== expectedCovered) throw new GatewayCoverError('STALE');
    if (initiative.absorbsGatewayCostByKorum === cover) return false;
    // Publicada con la pasarela fuera de la meta: quitar la marca retendría al liquidar un dinero que nunca se pidió (el proyecto recibiría menos).
    if (!gatewayLineInGoal(initiative)) throw new GatewayCoverError('LINE_OUTSIDE_GOAL');
    if ((await tx.escrowPayout.count({ where: { initiativeId } })) > 0) throw new GatewayCoverError('PAYOUT_REQUESTED');
    if (initiative.selfBoostCents > 0) throw new GatewayCoverError('SELF_BOOST_APPLIED');
    await tx.initiative.update({
      where: { id: initiativeId },
      data: { absorbsGatewayCostByKorum: cover, gatewayCoveredAt: cover ? now : null, gatewayCoveredById: cover ? actor.userId : null }
    });
    const amountCents = coveredGatewayCostCents(initiative);
    const facts = { cover, gatewayFeeCents: initiative.gatewayFeeCents, coveredCostCents: amountCents, gatewayVatOnTop: initiative.gatewayVatOnTop };
    const who = { ...auditWho(actor, meta), organizationId: initiative.organizationId, targetType: 'Initiative', targetId: String(initiativeId) };
    // La entidad ve qué se decidió (y recibe el motivo por email); la nota se queda además en la consola.
    await writeAudit(tx, { ...who, action: cover ? 'initiative.gateway_covered' : 'initiative.gateway_uncovered', metadata: facts });
    await writeAudit(tx, { ...who, action: 'initiative.gateway_cover_internal', metadata: { ...facts, note } });
    await notifySigners(tx, initiative.organizationId, cover ? 'gateway.covered' : 'gateway.uncovered', `${initiativeId}:${now.getTime()}`, {
      title: initiative.title,
      initiativeId,
      amountCents: initiative.gatewayFeeCents,
      note
    });
    return true;
  });
}
