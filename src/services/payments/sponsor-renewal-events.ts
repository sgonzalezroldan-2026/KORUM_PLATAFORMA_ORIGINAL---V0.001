import { PAID_RENEWAL_WHERE } from '@/core/sponsors/sponsor-mode-rules';
import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { duplicateRefundUntil } from '@/core/sponsors/sponsor-deadline-rules';
import { renewalExpiry } from '@/core/sponsors/sponsor-reassignment-rules';
import { signSponsorLink } from '@/core/sponsors/sponsor-renewal-token';
import type { Db } from '@/lib/db';
import { depositEntityVat } from '@/services/sponsors/sponsor-admission';
import { relocateSponsor } from '@/services/sponsors/sponsor-reassignment.service';
import { rectifyInvoice } from '@/services/invoicing/invoice.service';
import { approveRefundInTx, PaymentReconciliationError, type ContributionRow } from './payment-reversals';
import { issueFeeInvoice, type InvoicingContext, type SponsorRow } from './sponsor-fee-invoice';

/** Años encadenados que se siguen como mucho al buscar el último pagado (en la práctica, uno o dos). */
const MAX_CHAINED_RENEWALS = 10;

/**
 * Renovación anual pagada (Sprint 4.2d). La entidad ya admitió a este comercio, así que no vuelve a la moderación: queda aprobado y su distintivo sigue
 * al anterior sin perder días. Su dinero ha entrado en su bolsa y se coloca en la misma transacción según la regla de la entidad (o espera en la bolsa,
 * con su plazo). El cobro nunca es «tardío»: no va a una campaña concreta. El comercio recibe un email con lo que ha pasado y sus documentos.
 *
 * Una renovación pagada dos veces (dos pestañas, un reintento) renueva el año siguiente (encadenado a la renovación ya pagada) y, desde el Sprint 5.16c
 * (decisión 25), su dinero espera 14 días sin repartirse: el comercio lo recupera entero con el botón de su email o, si no lo pide, vale como la renovación
 * del año siguiente (`releaseHeldRenewalInTx`). Se devuelve al momento si el año anterior ya no estaba vigente (no admitido o devuelto).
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
    tx.sponsor.update({ where: { id }, data: { autoRenew: false }, select: { expiresAt: true, status: true, renewals: { where: PAID_RENEWAL_WHERE, select: { id: true }, take: 1 } } });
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
    await approveRefundInTx(tx, contribution.id, { cause: 'LATE_CHARGE', lateCharge: true, at: occurredAt });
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
  const chained = renewedFromId !== sponsor.renewedFromId;
  // Segundo pago de la misma renovación (decisión 25, Sprint 5.16c): su dinero espera 14 días en su bolsa sin repartirse, con el IVA de la entidad aún en espera,
  // para que el comercio pueda recuperarlo entero con un botón. Si no lo pide, la tarea de comercios lo suelta como la renovación del año siguiente.
  const heldUntil = chained ? duplicateRefundUntil(occurredAt) : null;
  await tx.sponsor.update({
    where: { id: sponsor.id },
    data: { status: 'CREDIT_POOL', creditPoolAt: occurredAt, paidAt: occurredAt, admittedAt: occurredAt, expiresAt, reassignedCents: sponsor.amountCents, duplicateHeldUntil: heldUntil }
  });
  if (heldUntil) {
    await issueFeeInvoice(tx, sponsor, order, occurredAt, invoicing, true);
    await tx.outboxMessage.createMany({
      data: [
        {
          idempotencyKey: `sponsor.renewed:${sponsor.id}`,
          templateKey: 'sponsor.renewed',
          locale: contribution.locale,
          toAddress: sponsor.email,
          organizationId: sponsor.organizationId,
          // El enlace para recuperar el pago es secreto (`secretFields`) y vale hasta el final de los 14 días: esa es la fecha propia del mensaje (`expiresAt`), y la del
          // distintivo va aparte (`badgeExpiresAt`). Un email que no salió en ese plazo ya no ofrece un botón que no sirve.
          payloadJson: {
            sponsorId: sponsor.id,
            level: sponsor.categoryLevel,
            amountCents: sponsor.amountCents,
            expiresAt: heldUntil.toISOString(),
            badgeExpiresAt: expiresAt.toISOString(),
            chained: true,
            refundUntil: heldUntil.toISOString(),
            ...(documentsSecret ? { refundToken: signSponsorLink(documentsSecret, 'duplicate', sponsor.id), order, sig: signCheckoutResult(documentsSecret, order) } : {})
          }
        }
      ],
      skipDuplicates: true
    });
    return;
  }
  // El distintivo anterior termina donde empieza el nuevo: el directorio no enseña dos veces al mismo comercio, y ya no se le vuelve a pedir renovar.
  await tx.sponsor.update({ where: { id: renewedFromId }, data: { expiresAt: new Date(Math.min(previous.expiresAt.getTime(), occurredAt.getTime())) } });
  // Primero se coloca el dinero y después se emite la factura: colocar bloquea las campañas y luego la fila global, y la factura bloquea la global. Con este orden, en todo el
  // código se bloquean antes las campañas que la fila global, y dos transacciones a la vez no se esperan en cruz (auditoría financiera del 5.3, N1).
  const outcome = await relocateSponsor(tx, sponsor.id, occurredAt, { notice: 'NONE' });
  await issueFeeInvoice(tx, sponsor, order, occurredAt, invoicing, true);
  // La renovación ya está admitida: el IVA de la entidad (publicidad) pasa a su Fondo de actividades (Sprint 5.16a).
  await depositEntityVat(tx, sponsor.id, occurredAt);
  const destination =
    outcome.kind === 'PLACED' ? { placed: outcome.titles.slice(0, 5), more: Math.max(0, outcome.titles.length - 5) } : outcome.kind === 'POOLED' ? { poolDeadline: outcome.deadline.toISOString(), manual: outcome.manual } : outcome.kind === 'FUNDED' ? { fund: true } : {};
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `sponsor.renewed:${sponsor.id}`,
        templateKey: 'sponsor.renewed',
        locale: contribution.locale,
        toAddress: sponsor.email,
        organizationId: sponsor.organizationId,
        payloadJson: { sponsorId: sponsor.id, level: sponsor.categoryLevel, amountCents: sponsor.amountCents, expiresAt: expiresAt.toISOString(), chained: false, ...destination, ...(documentsSecret ? { order, sig: signCheckoutResult(documentsSecret, order) } : {}) }
      }
    ],
    skipDuplicates: true
  });
}

/**
 * Suelta la renovación pagada dos veces cuyos 14 días han pasado sin que el comercio pidiera la devolución (decisión 25): vale como la renovación del año siguiente.
 * El año ya pagado termina donde empieza este, su dinero se coloca con la regla de la entidad y el IVA de la entidad pasa a su Fondo. Lo hace la tarea de comercios.
 */
export async function releaseHeldRenewalInTx(tx: Db, sponsorId: number, now: Date, invoicing?: InvoicingContext): Promise<boolean> {
  const held = await tx.sponsor.findUnique({ where: { id: sponsorId }, select: { id: true, organizationId: true, status: true, duplicateHeldUntil: true, renewedFromId: true, contribution: { select: { initiativeId: true } } } });
  if (!held?.contribution || held.status !== 'CREDIT_POOL' || held.duplicateHeldUntil === null || held.duplicateHeldUntil.getTime() > now.getTime() || held.renewedFromId === null) return false;
  // La campaña del cobro primero, como la devolución que pide el comercio: las dos se ordenan y solo una reclama la retención.
  await tx.initiative.update({ where: { id: held.contribution.initiativeId }, data: { updatedAt: now } });
  const { count } = await tx.sponsor.updateMany({ where: { id: held.id, status: 'CREDIT_POOL', duplicateHeldUntil: { not: null } }, data: { duplicateHeldUntil: null } });
  if (count !== 1) return false;
  const previous = await tx.sponsor.findUniqueOrThrow({ where: { id: held.renewedFromId }, select: { expiresAt: true, status: true } });
  if (previous.status !== 'APPROVED' && previous.status !== 'CREDIT_POOL') {
    // El año que renovaba se devolvió mientras esperaba (un contracargo): este pago ya no renueva nada y se devuelve entero, como al cobrarse con el año anterior
    // ya no vigente, con la rectificativa de su gestión (auditoría financiera del 5.16c, H7). Sin el NIF emisor no se puede rectificar: espera a la próxima pasada.
    const invoice = await tx.invoice.findFirst({ where: { sponsorId: held.id, invoiceType: 'F1', rectifications: { none: {} } }, select: { id: true } });
    if (invoice && !invoicing) throw new PaymentReconciliationError(`La renovación ${held.id} se debe devolver y falta el NIF emisor para rectificar su factura.`);
    const charge = await tx.contribution.findFirstOrThrow({ where: { sponsorId: held.id }, select: { id: true } });
    await approveRefundInTx(tx, charge.id, { cause: 'LATE_CHARGE', lateCharge: true, at: now });
    if (invoice && invoicing) await rectifyInvoice(tx, { invoiceId: invoice.id, issuerTaxId: invoicing.issuerTaxId, issuerName: invoicing.issuerName, keyring: invoicing.keyring, concept: 'Anulación del servicio de gestión: renovación de un año ya no vigente' }, now);
    await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: held.organizationId, action: 'sponsor.renewal_refunded', targetType: 'Sponsor', targetId: String(held.id), metadataJson: { reason: 'PREVIOUS_NOT_ACTIVE', renewedFromId: held.renewedFromId } } });
    return true;
  }
  await tx.sponsor.update({ where: { id: held.renewedFromId }, data: { expiresAt: new Date(Math.min(previous.expiresAt.getTime(), now.getTime())) } });
  await relocateSponsor(tx, held.id, now);
  await depositEntityVat(tx, held.id, now);
  await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: held.organizationId, action: 'sponsor.duplicate_released', targetType: 'Sponsor', targetId: String(held.id), metadataJson: {} } });
  return true;
}
