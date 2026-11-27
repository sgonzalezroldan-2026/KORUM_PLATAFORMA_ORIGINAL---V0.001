import { canIssueTaxCertificate, guaranteeChoices } from '@/core/checkout/checkout-rules';
import { sellerKindOf, type PaymentTermsOffer } from '@/core/legal/payment-terms';
import { PROVINCES } from '@/core/onboarding/provinces';
import { groupSlug, orderedGroupClusters } from '@/core/public/course-challenge';
import type { InitiativeDetailData } from '@/core/public/view-model';
import type { CheckoutOffer } from '@/components/checkout/checkout-draft';
import type { CheckoutContext } from '@/repositories/checkout.repository';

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
  const closedReason = voucher
    ? card.closed || context.closesAt <= input.now ? 'ended' : card.achieved && !voucher.noProduct ? 'soldOut' : null
    : card.achieved ? (ticketing ? 'soldOut' : 'achieved') : card.closed || context.closesAt <= input.now ? 'ended' : ticketing && card.ticketsAvailable === 0 ? 'soldOut' : null;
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

