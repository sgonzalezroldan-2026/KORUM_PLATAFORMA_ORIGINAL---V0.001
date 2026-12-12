import { spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { formatCents } from '@/core/finance/money';
import type { PaymentTermsOffer } from '@/core/legal/payment-terms';
import { hashIpSubnet } from '@/core/security/device-signals';
import { calculateSponsorCharge, newSponsorshipOrder, sponsorFeeBpsFor, sponsorLevelOf, sponsorshipExpiry, sponsorshipInputSchema, sponsorshipInvalidField, type SponsorshipInvalidField } from '@/core/sponsors/sponsorship-rules';
import { sealDonorTaxId, sealSponsorTaxId, sponsorTaxIdHmac } from '@/core/tax/tax-id-vault';
import { validateTaxId } from '@/core/tax/tax-id';
import { inTransaction } from '@/lib/db';
import { reserveAttempt } from '@/lib/rate-limit';
import { CHECKOUT_RULE } from '@/lib/rate-limit-rules';
import { entitySponsorshipBlock, isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { entitySponsorshipPath } from '@/lib/seo/portal-routes';
import { getEntitySponsorshipContext, getSponsorshipContext, isMatchingPoolTaken } from '@/repositories/sponsorship.repository';
import { ResourceNotFoundError } from '@/repositories/tenant-guard';
import { checkAcceptedTerms, recordPaymentAcceptance } from '@/services/legal/payment-acceptance';
import { loadLockedContribution } from '@/services/payments/payment-reversals';
import { findAmplifiable, yearTotalCents } from '@/services/sponsors/sponsor-admission';
import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { startHostedRedirect } from './hosted-checkout';
import type { CheckoutDeps, CheckoutRequestContext } from './checkout.service';

/**
 * Inicio del pago de un comercio (Sprint 3.5, QA-F05). Mismo camino que el de las familias: se valida lo que envía el navegador, se crea el
 * patrocinio y su cobro `PENDING`, y se envía a la página de pago de Paycomet. El dinero solo se asienta cuando llega la notificación firmada
 * (`completeSponsorship`). El patrocinio nace `PENDING` y sin `paidAt`.
 *
 * Desde el Sprint 5.16a cada pago lleva el **modo de la entidad en ese momento** (decisión 23): en donación, la gestión de donación y, para el certificado y
 * el Modelo 182, el NIF, la razón social y la provincia del comercio como donante (queda admitido al cobrarse, sin moderación); en publicidad, la gestión de
 * publicidad y el IVA de la entidad encima del nivel, y la entidad lo modera tras el cobro. Si el comercio ya está admitido en publicidad este año (mismo NIF),
 * el pago es una **ampliación** de su año (decisión 25): vence con él, suma a su categoría y no se modera.
 *
 * Desde el Sprint 5.16b (`L-088`, decisión 48) no se cobra sin la casilla de las condiciones para comercios con la versión vigente, que se guarda con el cobro
 * en la misma transacción; y el pago lleva la dirección del comercio, su web y, en publicidad, la razón social y el domicilio fiscal de su factura si son
 * distintos (decisiones 52 y 114).
 *
 * Desde el Sprint 5.22b (decisiones 243 y 244), un **colegio con ánimo de lucro** solo recibe comercios en publicidad y sin campaña (`initiativeId: null`): el
 * patrocinio no es de ninguna campaña (`Sponsor.initiativeId` vacío) y su cobro se apoya en su último evento o venta de vales, como el de una renovación,
 * sin sumarle nada; al cobrarse va a la bolsa del comercio y, al admitirse, a su Fondo de actividades. Por una campaña suya (publicada antes) ya no se le
 * patrocina, y en modo donación tampoco.
 */

/** Lo que el pago necesita saber de dónde va: una campaña que recauda o, para un colegio con ánimo de lucro, la entidad (sin campaña). */
type SponsorshipTarget = {
  organizationId: string;
  organization: { sponsorTiersCents: number[]; sponsorFeeBps: number; sponsorDonationFeeBps: number; sponsorMode: 'DONATION' | 'ADVERTISING' };
  /** La campaña del patrocinio, o `null` si es de la entidad. */
  initiativeId: number | null;
  /** La iniciativa del cobro: la campaña o, sin ella, la de apoyo. */
  anchorId: number;
  matchingPoolTaken: boolean;
};

async function resolveTarget(deps: CheckoutDeps, orgSlug: string, initiativeId: number | null, now: Date): Promise<SponsorshipTarget | null> {
  try {
    if (initiativeId === null) {
      const { organization, anchorId } = await getEntitySponsorshipContext(deps.db, orgSlug);
      if (entitySponsorshipBlock({ legalForm: organization.legalForm, sponsorMode: organization.sponsorMode, anchorId, tiersCount: organization.sponsorTiersCents.length }) !== null || anchorId === null) return null;
      return { organizationId: organization.id, organization, initiativeId: null, anchorId, matchingPoolTaken: true };
    }
    const sponsorship = await getSponsorshipContext(deps.db, orgSlug, initiativeId, now);
    // Un colegio con ánimo de lucro ya no recibe comercios por una campaña (decisiones 243 y 244): ni en donación ni en publicidad.
    if (isForProfitSchool(sponsorship.organization.legalForm)) return null;
    if (sponsorship.status !== 'FUNDRAISING' || !paymentsOpen(sponsorship.closesAt, now)) return null;
    return { organizationId: sponsorship.organizationId, organization: sponsorship.organization, initiativeId: sponsorship.id, anchorId: sponsorship.id, matchingPoolTaken: sponsorship.matchingPoolTaken };
  } catch (error) {
    if (error instanceof ResourceNotFoundError) return null;
    throw error;
  }
}

export type SponsorshipStart =
  | { status: 'REDIRECT'; url: string }
  | { status: 'INVALID'; field: SponsorshipInvalidField }
  | { status: 'CLOSED' }
  /** La entidad cambió el modo de sus comercios mientras se rellenaba el formulario: hay que volver a verlo con el importe nuevo. */
  | { status: 'CHANGED' }
  /** Se publicó otra versión de las condiciones mientras se rellenaba: se enseña la nueva y se vuelve a marcar la casilla. */
  | { status: 'TERMS_CHANGED'; terms: PaymentTermsOffer }
  | { status: 'RATE_LIMITED' }
  | { status: 'UNAVAILABLE' };

/** Deja como fallido un patrocinio cuya página de pago no se pudo abrir. El comercio queda sin `paidAt`: la moderación solo ve los cobrados. */
async function abandonPendingSponsorship(deps: CheckoutDeps, order: string): Promise<void> {
  await inTransaction(deps.db, async (tx) => {
    const contribution = await loadLockedContribution(tx, { paycometOrder: order });
    if (contribution) await tx.contribution.updateMany({ where: { id: contribution.id, status: 'PENDING' }, data: { status: 'FAILED' } });
  });
}

/** `''` si lo escrito es lo mismo que el dato del comercio (sin distinguir mayúsculas ni espacios): así solo se guarda lo que de verdad es distinto. */
function differentOr(value: string, same: string): string {
  const clean = value.trim();
  return clean.toLocaleLowerCase('es').replace(/\s+/g, ' ') === same.trim().toLocaleLowerCase('es').replace(/\s+/g, ' ') ? '' : clean;
}

export async function startSponsorship(deps: CheckoutDeps, raw: unknown, context: CheckoutRequestContext): Promise<SponsorshipStart> {
  const parsed = sponsorshipInputSchema.safeParse(raw);
  if (!parsed.success) return { status: 'INVALID', field: sponsorshipInvalidField(raw) };
  const input = parsed.data;
  const now = deps.now ?? new Date();
  const taxId = validateTaxId(input.taxId);
  if (!taxId.valid) return { status: 'INVALID', field: 'taxId' };

  // El límite es el mismo que el de las familias: cada inicio crea un patrocinio y un cobro pendientes.
  if (!(await reserveAttempt(deps.db, `${CHECKOUT_RULE.prefix}${hashIpSubnet(deps.hmacSecret, context.ip)}`, CHECKOUT_RULE, now))) return { status: 'RATE_LIMITED' };
  // Sin las condiciones para comercios publicadas no se cobra; con otra versión que la aceptada, tampoco.
  const terms = await checkAcceptedTerms(deps.db, 'SPONSOR', input.locale, input.terms);
  if (terms.status === 'UNAVAILABLE') return { status: 'UNAVAILABLE' };
  if (terms.status === 'CHANGED') return { status: 'TERMS_CHANGED', terms: terms.terms };

  const sponsorship = await resolveTarget(deps, input.orgSlug, input.initiativeId, now);
  if (!sponsorship) return { status: 'CLOSED' };
  const { organization } = sponsorship;
  // El nivel lo elige el comercio entre los de la entidad: cualquier otro importe se rechaza, nunca se redondea.
  if (!organization.sponsorTiersCents.includes(input.tierCents)) return { status: 'INVALID', field: 'tier' };
  if (input.matchingPool && sponsorship.matchingPoolTaken) return { status: 'INVALID', field: 'matching' };

  const mode = organization.sponsorMode;
  if (input.expectedMode !== undefined && input.expectedMode !== mode) return { status: 'CHANGED' };
  const charge = calculateSponsorCharge(input.tierCents, sponsorFeeBpsFor(organization, mode), mode);
  const cifHmac = sponsorTaxIdHmac(deps.hmacSecret, sponsorship.organizationId, taxId.normalized);
  // El mismo comercio ya admitido este año en publicidad: este pago amplía su año (se vuelve a comprobar al cobrarse).
  const year = mode === 'ADVERTISING' ? await findAmplifiable(deps.db, sponsorship.organizationId, cifHmac, now) : null;
  const { level, rank } = sponsorLevelOf((year ? yearTotalCents(year) : 0) + input.tierCents, organization.sponsorTiersCents);
  const order = newSponsorshipOrder();
  const email = input.email.toLowerCase();
  // Un comercio que dona es un donante (Ley 49/2002): su NIF, su razón social y su provincia van con el cobro, como los de una familia, para el certificado
  // y el Modelo 182. La provincia es opcional: sin ella el certificado sale igual, pero no entra en el fichero (la entidad lo ve en lo que queda fuera).
  // La factura de la entidad (solo en publicidad) va a la razón social y al domicilio fiscal, si son otros que el nombre y la dirección del comercio.
  const billing = mode === 'ADVERTISING' ? { billingName: differentOr(input.billingName, input.businessName), billingAddress: differentOr(input.billingAddress, input.address) } : { billingName: '', billingAddress: '' };
  const donor = mode === 'DONATION' ? { donorFullName: input.businessName.toLocaleUpperCase('es'), donorProvinceCode: input.provinceCode ?? null, ...sealDonorTaxId(taxId.normalized, { keyring: deps.keyring, hmacSecret: deps.hmacSecret }) } : {};

  // Si el mismo comercio (su NIF) se dio de baja de los emails de renovación de esta entidad, sigue de baja: la invitación de la entidad no le vuelve a llegar. Solo
  // si marca otra vez «renovar cada año» lo está pidiendo de nuevo (decisión 122; auditoría de seguridad del 5.16c, 3).
  const optedOut = mode === 'ADVERTISING' && !input.autoRenew ? await deps.db.sponsor.findFirst({ where: { organizationId: sponsorship.organizationId, cifHmac, renewalOptOutAt: { not: null } }, select: { renewalOptOutAt: true } }) : null;
  const taken = await inTransaction(deps.db, async (tx) => {
    if (input.matchingPool) {
      // Se bloquea la iniciativa y se vuelve a comprobar: dos comercios que piden la bolsa a la vez no pueden ocuparla los dos.
      const locked = await tx.initiative.update({ where: { id: sponsorship.anchorId }, data: { updatedAt: new Date() }, select: { matchingPoolTotalCents: true } });
      if (await isMatchingPoolTaken(tx, sponsorship.anchorId, locked.matchingPoolTotalCents, now)) return true;
    }
    const sponsor = await tx.sponsor.create({
      data: {
        organizationId: sponsorship.organizationId,
        initiativeId: sponsorship.initiativeId,
        // Una ampliación lleva el nombre de su año, que la entidad ya moderó: así ni la bolsa Matching 2x ni la factura enseñan un nombre sin revisar.
        name: year?.name ?? input.businessName,
        ...sealSponsorTaxId(deps.keyring, sponsorship.organizationId, taxId.normalized),
        cifHmac,
        contactPerson: input.contactPerson,
        phone: input.phone,
        email,
        address: input.address,
        website: input.website,
        ...billing,
        sector: input.sector,
        categoryLevel: level,
        tierRank: rank,
        tierLabel: `${mode === 'DONATION' ? 'Donación íntegra' : year ? 'Ampliación íntegra' : 'Patrocinio íntegro'} ${formatCents(charge.amountCents, 'es')} (+${formatCents(charge.feeCents, 'es')} gestión)`,
        amountCents: charge.amountCents,
        feeGeneratedCents: charge.feeCents,
        mode,
        entityVatCents: charge.entityVatCents,
        amplifiesId: year?.id ?? null,
        isMatchingPool: input.matchingPool,
        // Un comercio que dona no tiene ventaja, cartel ni renovación (decisión 23); una ampliación renueva con su año.
        promo: mode === 'ADVERTISING' ? input.promo : '',
        code: mode === 'ADVERTISING' ? input.promoCode.toUpperCase() : '',
        autoRenew: mode === 'ADVERTISING' && !year && input.autoRenew,
        renewalOptOutAt: optedOut?.renewalOptOutAt ?? null,
        status: 'PENDING',
        expiresAt: year?.expiresAt ?? sponsorshipExpiry(now)
      },
      select: { id: true }
    });
    const contribution = await tx.contribution.create({
      data: {
        organizationId: sponsorship.organizationId,
        initiativeId: sponsorship.anchorId,
        sponsorId: sponsor.id,
        guestEmail: email,
        locale: input.locale,
        fiscalYear: spanishFiscalYear(now),
        type: 'SPONSORSHIP',
        amountCents: charge.amountCents,
        totalChargedCents: charge.totalChargedCents,
        ...donor,
        paymentMethod: input.method,
        paycometOrder: order,
        status: 'PENDING',
        createdAt: now
      },
      select: { id: true }
    });
    // La versión aceptada va con el cobro, en la misma transacción: sin ella no hay pago que cobrar.
    await recordPaymentAcceptance(tx, { contributionId: contribution.id, userId: null, terms: terms.terms, now });
    return false;
  });
  if (taken) return { status: 'INVALID', field: 'matching' };

  // Sin campaña, la vuelta de la página de pago lleva a la propia página de patrocinio de la entidad, con la firma del pedido (como la renovación).
  const returnUrl = sponsorship.initiativeId === null ? `${absoluteUrl(input.locale, entitySponsorshipPath(input.orgSlug))}?${new URLSearchParams({ pedido: order, sig: signCheckoutResult(deps.hmacSecret, order) }).toString()}` : undefined;
  const url = await startHostedRedirect(deps.provider, deps.hmacSecret, { order, totalChargedCents: charge.totalChargedCents, method: input.method, orgSlug: input.orgSlug, initiativeId: sponsorship.anchorId, locale: input.locale, ip: context.ip, ...(returnUrl ? { returnUrl } : {}) });
  if (url) return { status: 'REDIRECT', url };
  await abandonPendingSponsorship(deps, order);
  return { status: 'UNAVAILABLE' };
}
