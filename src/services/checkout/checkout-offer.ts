import { canIssueTaxCertificate, guaranteeChoices } from '@/core/checkout/checkout-rules';
import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { sellerKindOf, type PaymentTermsOffer } from '@/core/legal/payment-terms';
import { PROVINCES } from '@/core/onboarding/provinces';
import { groupSlug, orderedGroupClusters } from '@/core/public/course-challenge';
import type { InitiativeDetailData } from '@/core/public/view-model';
import type { CheckoutOffer } from '@/components/checkout/checkout-draft';
import type { CheckoutContext } from '@/repositories/checkout.repository';

/**
 * Si el pago dice que la pasarela la paga KORUM (decisión 174): solo en una campaña con presupuesto que ya superó su meta, como la quinta línea de la ficha
 * (`publicSurplus`); antes de superarla no se dice a nadie que KORUM la cubre.
 */
export function offerGatewayCovered(surpassed: boolean, format: CheckoutContext['format'], absorbsGatewayCostByKorum: boolean): boolean {
  return surpassed && format === 'BUDGET' && absorbsGatewayCostByKorum;
}

/**
 * Lo que el checkout enseña a la familia, construido en el servidor con los datos públicos de la ficha y las condiciones de la entidad. Solo
 * datos públicos y derivados: nunca correos de otras personas ni importes internos de la pizarra.
 */
export function buildCheckoutOffer(input: {
  orgSlug: string;
  title: string;
  contentLang: string | undefined;
  detail: InitiativeDetailData;
  context: CheckoutContext;
  requestedGroup: string;
  sessionEmail: string | null;
  now: Date;
  /** Las condiciones vigentes de este pago (`currentPaymentTerms`). */
  terms: PaymentTermsOffer | null;
  company: { legalName: string | null; privacyEmail: string | null };
}): CheckoutOffer {
  const { detail, context } = input;
  const { card } = detail;
  const ticketing = context.format === 'TICKETING';
  const voucher = card.voucher;
  const organization = context.organization;
  // Una venta de vales agotada sigue abierta si ofrece «sin producto»; cerrada o pasada su validez, ya no (`card.closed` lo dice con las reglas del motor).
  // Abierta, pero a menos de 20 minutos de su cierre: los pagos ya se cerraron (Sprint 5.17b, decisión 79), y se dice así, no «ha terminado».
  const paymentsOver = context.status === 'FUNDRAISING' && context.closesAt > input.now && !paymentsOpen(context.closesAt, input.now);
  const ended = paymentsOver ? 'paymentsClosed' : 'ended';
  const closedReason = voucher
    ? card.closed || !paymentsOpen(context.closesAt, input.now) ? ended : card.achieved && !voucher.noProduct ? (card.heldOnly ? 'held' : 'soldOut') : null
    : // Una campaña que superó su meta sigue admitiendo aportaciones hasta 20 minutos antes de su cierre (Sprint 5.17b, decisiones 68 y 79).
      card.achieved && !card.surpassed ? (ticketing ? (card.heldOnly ? 'held' : 'soldOut') : 'achieved') : card.closed || !paymentsOpen(context.closesAt, input.now) ? ended : ticketing && card.ticketsAvailable === 0 ? 'soldOut' : null;
  const clusters = context.rewardEnabled && !voucher ? orderedGroupClusters(organization.vertical, organization.participationGroupsJson) : [];
  const allGroups = clusters.flatMap((cluster) => cluster.items);
  // `?grupo=` del enlace compartido preselecciona el curso: se compara con los grupos de la entidad, nunca se usa el texto tal cual.
  const preselected = input.requestedGroup ? (allGroups.find((groupName) => groupSlug(groupName) === input.requestedGroup) ?? null) : null;
  const certificate = !ticketing && canIssueTaxCertificate(organization);

  return {
    orgSlug: input.orgSlug,
    initiativeId: context.id,
    title: input.title,
    entityName: organization.name,
    legalName: organization.legalName,
    vertical: organization.vertical,
    contentLang: input.contentLang,
    kind: voucher ? 'VOUCHER' : ticketing ? 'TICKET' : 'DONATION',
    closedReason,
    // Antes de pagar se avisa de que la meta ya está conseguida y de que lo nuevo va a la reserva adicional del proyecto (decisión 68).
    goalSurpassed: card.surpassed,
    gatewayCovered: offerGatewayCovered(card.surpassed, context.format, context.absorbsGatewayCostByKorum),
    closesAtIso: detail.closesAtIso,
    paymentsCloseAtIso: detail.paymentsCloseAtIso,
    donation: ticketing ? null : { presetsCents: organization.donationPresetsCents, defaultIdx: organization.defaultDonationIdx },
    voucher: voucher
      ? { capped: voucher.capped, available: voucher.available, units: voucher.units, validUntilIso: voucher.validUntilIso, noProduct: voucher.noProduct, pricing: { mode: voucher.feeMode, priceCents: voucher.priceCents, fee: { fixedCents: voucher.feeFixedCents, pctBps: voucher.feeBps } } }
      : null,
    ticket:
      ticketing && !voucher && detail.ticket
        ? {
            subtype: 'EVENT',
            available: card.ticketsAvailable,
            max: card.ticketMax,
            venue: detail.ticket.venue,
            pricing: { mode: detail.ticket.mode, priceCents: detail.ticket.priceCents, feeUnitCents: detail.ticket.feeUnitCents, buyerUnitCents: detail.ticket.buyerUnitCents }
          }
        : null,
    groups: clusters.map((cluster) => ({ group: cluster.group, items: cluster.items })),
    initialGroup: preselected,
    plaque: context.plaqueEnabled && !voucher,
    guarantee: { suggestedCents: organization.fullIntegrityCheckCents, choicesCents: guaranteeChoices(context.guaranteePresetsCents, organization.fullIntegrityCheckCents) },
    certificate,
    provinces: certificate ? PROVINCES.map((province) => ({ code: province.code, name: province.name })) : [],
    sessionEmail: input.sessionEmail,
    terms: input.terms,
    seller: ticketing ? sellerKindOf(organization) : null,
    company: input.company
  };
}

