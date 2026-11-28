import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { renewalExpiry } from '@/core/sponsors/sponsor-reassignment-rules';
import type { Db } from '@/lib/db';
import { depositEntityVat } from '@/services/sponsors/sponsor-admission';
import { relocateSponsor } from '@/services/sponsors/sponsor-reassignment.service';
import { approveRefundInTx, type ContributionRow } from './payment-reversals';
import { issueFeeInvoice, type InvoicingContext, type SponsorRow } from './sponsor-fee-invoice';

/** Años encadenados que se siguen como mucho al buscar el último pagado (en la práctica, uno o dos). */
const MAX_CHAINED_RENEWALS = 10;

/**
 * Renovación anual pagada (Sprint 4.2d). La entidad ya admitió a este comercio, así que no vuelve a la moderación: queda aprobado y su distintivo sigue
 * al anterior sin perder días. Su dinero ha entrado en su bolsa y se coloca en la misma transacción según la regla de la entidad (o espera en la bolsa,
 * con su plazo). El cobro nunca es «tardío»: no va a una campaña concreta. El comercio recibe un email con lo que ha pasado y sus documentos.
 *
 * Una renovación pagada dos veces (dos pestañas, un reintento) ya no se devuelve (decisión del promotor del 2026-11-10, Sprint 4.2f): el segundo pago
 * renueva el año siguiente (encadenado a la renovación ya pagada) y su dinero entra en la bolsa como cualquier otro. Solo se devuelve si el año anterior
 * ya no estaba vigente (no admitido o devuelto).
 */
export async function completeRenewalInTx(
  tx: Db,
  sponsor: SponsorRow & { renewedFromId: number },
  contribution: ContributionRow,
  order: string,
  occurredAt: Date,
  invoicing: InvoicingContext | undefined,
  documentsSecret: string | undefined
): Promise<void> {
  // Bloquea el año anterior (la escritura toma su fila): dos pedidos `KR` del mismo enlace pagados a la vez van uno detrás de otro. Quitarle la
  // renovación automática es correcto: este cobro lo renueva. Si ya estaba renovado, se sigue la cadena hasta el último año pagado.
  const lockYear = (id: number) =>
    tx.sponsor.update({ where: { id }, data: { autoRenew: false }, select: { expiresAt: true, status: true, renewals: { where: { paidAt: { not: null } }, select: { id: true }, take: 1 } } });
  let renewedFromId = sponsor.renewedFromId;
  let previous = await lockYear(renewedFromId);
  for (let hop = 0; hop < MAX_CHAINED_RENEWALS; hop += 1) {
    const next = previous.renewals[0];
    if (!next) break;
    renewedFromId = next.id;
    previous = await lockYear(renewedFromId);
  }
  if (previous.renewals.length > 0 || (previous.status !== 'APPROVED' && previous.status !== 'CREDIT_POOL')) {
    // El año anterior ya no está vigente (no admitido o devuelto): este cobro se devuelve entero, sin factura. Su dinero está en la bolsa (lo dijo su
    // asiento de cobro): marcado como salido del origen, la devolución lo saca de ahí y no toca la campaña de referencia.
    await tx.sponsor.update({ where: { id: sponsor.id }, data: { reassignedCents: sponsor.amountCents } });
    await approveRefundInTx(tx, contribution.id, { lateCharge: true, at: occurredAt });
    await tx.auditLog.create({
      data: { actorType: 'WEBHOOK', organizationId: sponsor.organizationId, action: 'sponsor.renewal_refunded', targetType: 'Sponsor', targetId: String(sponsor.id), metadataJson: { reason: previous.renewals.length > 0 ? 'ALREADY_RENEWED' : 'PREVIOUS_NOT_ACTIVE', renewedFromId } }
    });
    return;
  }
  if (renewedFromId !== sponsor.renewedFromId) {
    // Segundo pago de la misma renovación: renueva el año siguiente al ya pagado (el índice único sigue valiendo: un año, una renovación pagada).
    await tx.sponsor.update({ where: { id: sponsor.id }, data: { renewedFromId } });
    await tx.auditLog.create({ data: { actorType: 'WEBHOOK', organizationId: sponsor.organizationId, action: 'sponsor.renewal_chained', targetType: 'Sponsor', targetId: String(sponsor.id), metadataJson: { requestedFromId: sponsor.renewedFromId, renewedFromId } } });
  }
  const expiresAt = renewalExpiry(previous.expiresAt, occurredAt);
  await tx.sponsor.update({ where: { id: sponsor.id }, data: { status: 'CREDIT_POOL', creditPoolAt: occurredAt, paidAt: occurredAt, expiresAt, reassignedCents: sponsor.amountCents } });
  // El distintivo anterior termina donde empieza el nuevo: el directorio no enseña dos veces al mismo comercio, y ya no se le vuelve a pedir renovar.
  await tx.sponsor.update({ where: { id: renewedFromId }, data: { expiresAt: new Date(Math.min(previous.expiresAt.getTime(), occurredAt.getTime())) } });
  // Primero se coloca el dinero y después se emite la factura: colocar bloquea las campañas y luego la fila global, y la factura bloquea la global. Con este orden, en todo el
  // código se bloquean antes las campañas que la fila global, y dos transacciones a la vez no se esperan en cruz (auditoría financiera del 5.3, N1).
  const outcome = await relocateSponsor(tx, sponsor.id, occurredAt, { notice: 'NONE' });
  await issueFeeInvoice(tx, sponsor, order, occurredAt, invoicing, true);
  // La renovación ya está admitida: el IVA de la entidad (publicidad) pasa a su Fondo de actividades (Sprint 5.16a).
  await depositEntityVat(tx, sponsor.id, occurredAt);
  const destination =
    outcome.kind === 'PLACED' ? { placed: outcome.titles.slice(0, 5), more: Math.max(0, outcome.titles.length - 5) } : outcome.kind === 'POOLED' ? { poolDeadline: outcome.deadline.toISOString(), manual: outcome.manual } : {};
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `sponsor.renewed:${sponsor.id}`,
        templateKey: 'sponsor.renewed',
        locale: contribution.locale,
        toAddress: sponsor.email,
        organizationId: sponsor.organizationId,
        // `chained`: segundo pago de la misma renovación; el email se lo dice al comercio (auditoría de seguridad y legal del 4.2f, I2).
        payloadJson: { sponsorId: sponsor.id, level: sponsor.categoryLevel, amountCents: sponsor.amountCents, expiresAt: expiresAt.toISOString(), chained: renewedFromId !== sponsor.renewedFromId, ...destination, ...(documentsSecret ? { order, sig: signCheckoutResult(documentsSecret, order) } : {}) }
      }
    ],
    skipDuplicates: true
  });
}
