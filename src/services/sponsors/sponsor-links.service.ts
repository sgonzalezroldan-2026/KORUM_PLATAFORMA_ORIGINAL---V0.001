import { PAID_RENEWAL_WHERE } from '@/core/sponsors/sponsor-mode-rules';
import { readSponsorLink } from '@/core/sponsors/sponsor-renewal-token';
import type { Prisma } from '@/generated/prisma/client';
import { scrubSecrets } from '@/services/email/outbox-secrets';
import { hashIpSubnet } from '@/core/security/device-signals';
import { inTransaction, QUEUED_TRANSACTION, type Db } from '@/lib/db';
import { reserveAttempt } from '@/lib/rate-limit';
import { SPONSOR_LINK_RULE } from '@/lib/rate-limit-rules';
import { RectificationNotAllowedError, rectifyInvoice } from '@/services/invoicing/invoice.service';
import { approveRefundInTx } from '@/services/payments/payment-reversals';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';

/**
 * Los dos enlaces del comercio que no necesitan cuenta (Sprint 5.16c). Cada uno firma solo su comercio y su uso (`signSponsorLink`): otra entidad, otro comercio o
 * una firma mala responden lo mismo, «enlace no válido». Con límite de intentos por red, sin gastarlos con enlaces mal formados.
 *
 * - **Baja de los emails de renovación** (LSSI art. 21.2, decisión 122): deja de recibir avisos, enlaces e invitaciones a renovar de esa entidad, también en sus
 *   años siguientes y con el mismo NIF, y se apaga «renovar cada año». Los avisos del servicio (recibos, facturas, fin del distintivo) siguen llegando.
 * - **Renovación pagada dos veces** (decisión 25): durante 14 días desde el segundo pago, el comercio lo recupera entero (nivel, IVA de la entidad, gestión y su
 *   IVA) con un botón, con la rectificativa de la factura de la gestión. La devolución queda aprobada aquí y la envía quien llama al momento, o `MASS_REFUND`.
 *   El coste de la pasarela de esa devolución lo asume KORUM, como el de un comercio no admitido (decisión 78).
 */

/** Los emails de renovación, los que deja de recibir quien se da de baja. */
const RENEWAL_EMAIL_TEMPLATES = ['sponsor.renewalNotice', 'sponsor.renewalLink', 'sponsor.renewalInvite'] as const;

export type SponsorLinkRejection = 'INVALID_LINK' | 'CLOSED' | 'NEXT_PAID' | 'RATE_LIMITED' | 'INVOICING_UNAVAILABLE';

export class SponsorLinkError extends Error {
  readonly reason: SponsorLinkRejection;

  constructor(reason: SponsorLinkRejection) {
    super(`Enlace del comercio: ${reason}.`);
    this.name = 'SponsorLinkError';
    this.reason = reason;
  }
}

export interface SponsorLinkContext {
  db: Db;
  secret: string;
  ip: string | null;
}

async function guard(context: SponsorLinkContext, now: Date): Promise<void> {
  if (!(await reserveAttempt(context.db, `${SPONSOR_LINK_RULE.prefix}${hashIpSubnet(context.secret, context.ip)}`, SPONSOR_LINK_RULE, now))) throw new SponsorLinkError('RATE_LIMITED');
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Baja de los emails de renovación
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

async function loadOptOutTarget(db: Db, secret: string, orgSlug: string, token: string) {
  const sponsorId = readSponsorLink(secret, 'optOut', token);
  if (sponsorId === null) return null;
  return db.sponsor.findFirst({
    where: { id: sponsorId, mode: 'ADVERTISING', paidAt: { not: null }, organization: { slug: orgSlug, archivedAt: null } },
    select: { id: true, organizationId: true, name: true, cifHmac: true, renewalOptOutAt: true, organization: { select: { name: true } } }
  });
}

export type OptOutView = { status: 'INVALID' } | { status: 'OPEN' | 'DONE'; organizationName: string; sponsorName: string };

/** Lo que enseña la página de baja: el comercio y la entidad, y si ya se dio de baja. */
export async function loadOptOutView(db: Db, secret: string, orgSlug: string, token: string): Promise<OptOutView> {
  const target = await loadOptOutTarget(db, secret, orgSlug, token);
  if (!target) return { status: 'INVALID' };
  return { status: target.renewalOptOutAt ? 'DONE' : 'OPEN', organizationName: target.organization.name, sponsorName: target.name };
}

/** Da de baja de los emails de renovación al comercio del enlace y a sus otros años en la entidad (por su NIF). Repetirla no cambia nada. */
export async function optOutOfRenewalEmails(context: SponsorLinkContext, orgSlug: string, token: string, now: Date = new Date()): Promise<{ updated: number }> {
  const target = await loadOptOutTarget(context.db, context.secret, orgSlug, token);
  if (!target) throw new SponsorLinkError('INVALID_LINK');
  await guard(context, now);
  return inTransaction(context.db, async (tx) => {
    const sameBusiness = target.cifHmac ? [{ id: target.id }, { cifHmac: target.cifHmac }] : [{ id: target.id }];
    const affected = await tx.sponsor.findMany({ where: { organizationId: target.organizationId, mode: 'ADVERTISING', renewalOptOutAt: null, OR: sameBusiness }, select: { id: true } });
    const { count } = await tx.sponsor.updateMany({ where: { id: { in: affected.map((row) => row.id) } }, data: { renewalOptOutAt: now, autoRenew: false } });
    // Un aviso que ya estaba en cola no sale después de la baja (auditoría de seguridad del 5.16c, 4).
    const queued = await tx.outboxMessage.findMany({
      where: { organizationId: target.organizationId, status: 'PENDING', templateKey: { in: [...RENEWAL_EMAIL_TEMPLATES] }, OR: [...affected, { id: target.id }].map((row) => ({ payloadJson: { path: ['sponsorId'], equals: row.id } })) },
      select: { id: true, templateKey: true, payloadJson: true }
    });
    for (const message of queued) await tx.outboxMessage.update({ where: { id: message.id }, data: { status: 'CANCELLED', templateKey: message.templateKey, payloadJson: scrubSecrets(message.templateKey, message.payloadJson) as Prisma.InputJsonValue } });
    // La baja la pide el comercio: sin datos suyos en la auditoría, solo a cuántos años alcanza.
    await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: target.organizationId, action: 'sponsor.renewal_opt_out', targetType: 'Sponsor', targetId: String(target.id), metadataJson: { rows: count, via: 'LINK' } } });
    return { updated: count };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Renovación pagada dos veces
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

async function loadDuplicate(db: Db, secret: string, orgSlug: string, token: string) {
  const sponsorId = readSponsorLink(secret, 'duplicate', token);
  if (sponsorId === null) return null;
  return db.sponsor.findFirst({
    where: { id: sponsorId, renewedFromId: { not: null }, paidAt: { not: null }, organization: { slug: orgSlug, archivedAt: null } },
    select: {
      id: true,
      organizationId: true,
      status: true,
      name: true,
      paidAt: true,
      autoRenew: true,
      renewedFromId: true,
      duplicateHeldUntil: true,
      // Otro pago ya encadenado a este (un tercero): se recupera primero el último, para no dejar un año colgado de uno devuelto (auditoría financiera H7).
      renewals: { where: PAID_RENEWAL_WHERE, select: { id: true }, take: 1 },
      contribution: { select: { id: true, initiativeId: true, status: true, totalChargedCents: true } },
      organization: { select: { name: true } }
    }
  });
}

export type DuplicateRefundView =
  | { status: 'INVALID' }
  /** `OPEN`: se puede pedir; `REQUESTED`: ya se pidió (o ya se devolvió); `CLOSED`: pasaron los 14 días y vale como la renovación del año siguiente; `NEXT_PAID`: hay otro pago encadenado a este. */
  | { status: 'OPEN' | 'REQUESTED' | 'CLOSED' | 'NEXT_PAID'; organizationName: string; sponsorName: string; amountCents: number; refundUntil: Date | null };

export async function loadDuplicateRefundView(db: Db, secret: string, orgSlug: string, token: string, now: Date = new Date()): Promise<DuplicateRefundView> {
  const sponsor = await loadDuplicate(db, secret, orgSlug, token);
  if (!sponsor?.contribution) return { status: 'INVALID' };
  const base = { organizationName: sponsor.organization.name, sponsorName: sponsor.name, amountCents: sponsor.contribution.totalChargedCents, refundUntil: sponsor.duplicateHeldUntil };
  if (sponsor.status === 'REFUNDED' || sponsor.contribution.status === 'REFUND_PENDING' || sponsor.contribution.status === 'REFUNDED') return { status: 'REQUESTED', ...base };
  const open = sponsor.status === 'CREDIT_POOL' && sponsor.duplicateHeldUntil !== null && sponsor.duplicateHeldUntil.getTime() > now.getTime() && sponsor.contribution.status === 'COMPLETED';
  if (open && sponsor.renewals.length > 0) return { status: 'NEXT_PAID', ...base };
  return { status: open ? 'OPEN' : 'CLOSED', ...base };
}

/**
 * Aprueba la devolución del segundo pago: el 100 % de lo cobrado sale de donde está (su bolsa y la espera del IVA de la entidad, que no se movieron) y la factura de
 * la gestión se rectifica en la misma transacción. Sin el NIF emisor no se devuelve: quedaría una factura cobrada que ya no lo está. Devuelve el cobro, para enviarla.
 */
export async function refundDuplicateRenewal(context: SponsorLinkContext & { invoicing: InvoicingContext | undefined }, orgSlug: string, token: string, now: Date = new Date()): Promise<{ contributionId: number; amountCents: number }> {
  const target = await loadDuplicate(context.db, context.secret, orgSlug, token);
  if (!target?.contribution) throw new SponsorLinkError('INVALID_LINK');
  await guard(context, now);
  try {
    return await inTransaction(
      context.db,
      async (tx) => {
        const contributionId = target.contribution!.id;
        if (target.status !== 'CREDIT_POOL' || target.duplicateHeldUntil === null || target.duplicateHeldUntil.getTime() <= now.getTime()) throw new SponsorLinkError('CLOSED');
        if (target.renewals.length > 0) throw new SponsorLinkError('NEXT_PAID');
        const invoice = await tx.invoice.findFirst({ where: { sponsorId: target.id, invoiceType: 'F1', rectifications: { none: {} } }, select: { id: true } });
        if (invoice && !context.invoicing) throw new SponsorLinkError('INVOICING_UNAVAILABLE');
        // Primero la campaña del cobro, como la tarea que suelta la retención y como `approveRefundInTx`: las dos se ordenan. Después se reclama la retención: si la
        // tarea ganó, ya no queda nada retenido y no se devuelve.
        await tx.initiative.update({ where: { id: target.contribution!.initiativeId }, data: { updatedAt: now } });
        const { count } = await tx.sponsor.updateMany({ where: { id: target.id, status: 'CREDIT_POOL', duplicateHeldUntil: { gt: now } }, data: { duplicateHeldUntil: null } });
        if (count !== 1) throw new SponsorLinkError('CLOSED');
        await approveRefundInTx(tx, contributionId, { cause: 'SPONSOR_DUPLICATE', lateCharge: true, at: now });
        const refunded = await tx.contribution.findUniqueOrThrow({ where: { id: contributionId }, select: { status: true, totalChargedCents: true } });
        if (refunded.status !== 'REFUND_PENDING') throw new SponsorLinkError('CLOSED');
        await tx.sponsor.update({ where: { id: target.id }, data: { status: 'REFUNDED', creditPoolAt: null, autoRenew: false } });
        // Este segundo cobro le había quitado «renovar cada año» al año ya pagado (lo renovaba él): devuelto, ese año vuelve a renovarse como antes, salvo baja.
        if (target.autoRenew && target.renewedFromId !== null) await tx.sponsor.updateMany({ where: { id: target.renewedFromId, renewalOptOutAt: null }, data: { autoRenew: true } });
        if (invoice && context.invoicing) {
          await rectifyInvoice(
            tx,
            { invoiceId: invoice.id, issuerTaxId: context.invoicing.issuerTaxId, issuerName: context.invoicing.issuerName, keyring: context.invoicing.keyring, concept: 'Anulación del servicio de gestión: renovación pagada dos veces y devuelta a petición del comercio' },
            now
          );
        }
        await tx.auditLog.create({
          data: { actorType: 'SYSTEM', organizationId: target.organizationId, action: 'sponsor.duplicate_refunded', targetType: 'Sponsor', targetId: String(target.id), metadataJson: { refundCents: refunded.totalChargedCents, rectified: invoice !== null, via: 'LINK' } }
        });
        return { contributionId, amountCents: refunded.totalChargedCents };
      },
      QUEUED_TRANSACTION
    );
  } catch (error) {
    if (error instanceof RectificationNotAllowedError) throw new SponsorLinkError('INVOICING_UNAVAILABLE');
    throw error;
  }
}
