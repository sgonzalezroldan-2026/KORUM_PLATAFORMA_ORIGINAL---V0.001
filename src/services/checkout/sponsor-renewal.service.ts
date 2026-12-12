import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { entitySponsorshipAnchor } from '@/repositories/sponsorship.repository';
import { z } from 'zod';
import { NOT_LEAVING_WHERE, PUBLIC_ORGANIZATION_WHERE } from '@/repositories/entity-standing';
import { CHECKOUT_METHODS } from '@/core/checkout/checkout-limits';
import { signCheckoutResult, spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { acceptedTermsSchema, type PaymentTermsOffer } from '@/core/legal/payment-terms';
import { hashIpSubnet } from '@/core/security/device-signals';
import { renewalExpiry, renewalWindowOpen, type SponsorRenewalRule } from '@/core/sponsors/sponsor-reassignment-rules';
import { newRenewalOrder, readRenewalToken } from '@/core/sponsors/sponsor-renewal-token';
import { RENEWABLE_ORGANIZATION_WHERE, RENEWABLE_SPONSOR_WHERE, PAID_RENEWAL_WHERE } from '@/core/sponsors/sponsor-mode-rules';
import { maskTaxId, renewalDetailsSchema, renewalInvalidField, renewalOptions, tierForLevel, type RenewalDetails, type RenewalInvalidField, type RenewalLevelOption } from '@/core/sponsors/sponsor-renewal-rules';
import { calculateSponsorCharge, sponsorLevelOf } from '@/core/sponsors/sponsorship-rules';
import { formatCents } from '@/core/finance/money';
import { InvalidTaxIdError, openSponsorTaxId, sealSponsorTaxId, sponsorTaxIdHmac } from '@/core/tax/tax-id-vault';
import type { Keyring } from '@/core/security/crypto';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { reserveAttempt } from '@/lib/rate-limit';
import { CHECKOUT_RULE } from '@/lib/rate-limit-rules';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { sponsorRenewalPath } from '@/lib/seo/portal-routes';
import { checkAcceptedTerms, recordPaymentAcceptance } from '@/services/legal/payment-acceptance';
import type { CheckoutDeps, CheckoutRequestContext } from './checkout.service';
import { startHostedRedirect } from './hosted-checkout';

/**
 * Renovación anual de un comercio amigo (Sprint 4.2d). Sin tarjeta guardada: el comercio recibe un enlace firmado por email (preaviso de 30 días y el
 * día que vence) y paga en la página de Paycomet, con el mismo flujo que su primer patrocinio. Cada año es un patrocinio nuevo (fila y pedido `KR`
 * propios, con su factura); la entidad ya lo admitió, así que no vuelve a moderación. Su dinero entra en su bolsa y se coloca según la regla de la
 * entidad al confirmarse el cobro (`completeRenewalInTx`). El importe es el del año anterior; la gestión, la de publicidad de la entidad hoy.
 *
 * Solo renueva un año de publicidad de una entidad que sigue en publicidad (Sprint 5.16a): un comercio que dona no renueva, y si la entidad vuelve a donación
 * su distintivo termina en su fecha (decisión del promotor del 2026-11-27). La renovación lleva el IVA de la entidad encima del nivel, como cualquier pago en
 * publicidad.
 *
 * También renueva quien no marcó «renovar cada año» si la entidad le envió su invitación de ese año (Sprint 4.2f, `renewalInvitedAt`); su año nuevo
 * sigue sin renovación automática: el año siguiente necesitará otra invitación.
 *
 * Cada renovación es un pago: lleva la casilla de las condiciones para comercios con la versión vigente, que se guarda con su cobro (Sprint 5.16b, `L-088`).
 *
 * Desde el Sprint 5.16c el comercio elige el nivel, con su categoría actual ya marcada (decisión 121), y ve y corrige sus datos de facturación (`L-079`). El nivel tiene
 * que ser uno de los de la entidad; los datos, los del primer pago con sus mismas reglas.
 */

/** Comercio que se puede renovar con este enlace: el mismo vencimiento que firmó el enlace, aún en plazo y sin renovación pagada. */
async function findRenewable(db: KorumPrismaClient, secret: string, slug: string, token: string, now: Date) {
  const parsed = readRenewalToken(secret, token);
  if (!parsed) return { status: 'INVALID' as const };
  const sponsor = await db.sponsor.findFirst({
    where: { id: parsed.sponsorId, ...RENEWABLE_SPONSOR_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE, ...NOT_LEAVING_WHERE, ...RENEWABLE_ORGANIZATION_WHERE } },
    select: {
      id: true,
      organizationId: true,
      initiativeId: true,
      name: true,
      cifEnc: true,
      cifKeyVersion: true,
      cifHmac: true,
      contactPerson: true,
      phone: true,
      email: true,
      address: true,
      website: true,
      billingName: true,
      billingAddress: true,
      logoFileId: true,
      sector: true,
      categoryLevel: true,
      tierRank: true,
      tierLabel: true,
      amountCents: true,
      promo: true,
      code: true,
      status: true,
      autoRenew: true,
      renewalInvitedAt: true,
      renewalOptOutAt: true,
      paidAt: true,
      expiresAt: true,
      contribution: { select: { locale: true } },
      renewals: { where: PAID_RENEWAL_WHERE, select: { id: true }, take: 1 },
      organization: { select: { name: true, legalName: true, legalForm: true, sponsorFeeBps: true, sponsorRenewalRule: true, sponsorTiersCents: true } }
    }
  });
  if (!sponsor || sponsor.paidAt === null) return { status: 'INVALID' as const };
  if (sponsor.renewals.length > 0) return { status: 'RENEWED' as const };
  if (sponsor.expiresAt.getTime() !== parsed.expiresAt.getTime() || (sponsor.status !== 'APPROVED' && sponsor.status !== 'CREDIT_POOL') || !(sponsor.autoRenew || sponsor.renewalInvitedAt !== null) || !renewalWindowOpen(sponsor.expiresAt, now)) {
    return { status: 'EXPIRED' as const };
  }
  return { status: 'OK' as const, sponsor };
}

export type RenewalOffer =
  | { status: 'INVALID' | 'EXPIRED' | 'RENEWED' }
  | {
      status: 'OK';
      organizationName: string;
      /** Titular de la entidad (`{titular}` de las condiciones). */
      holder: string;
      name: string;
      level: 'ORO' | 'PLATA' | 'BRONCE';
      /** Los niveles de la entidad con lo que se pagaría en cada uno, y el que se propone: el de su categoría actual (decisión 121). */
      options: RenewalLevelOption[];
      proposedTierCents: number;
      newExpiresAt: string;
      /** Adónde irá el dinero: la regla de la entidad o, en un colegio con ánimo de lucro, su Fondo de actividades (Sprint 5.22b). */
      rule: SponsorRenewalRule | 'FUND';
      /** Sus datos de facturación del año anterior, para corregirlos (`L-079`). El NIF, tapado. */
      details: Omit<RenewalDetails, 'taxId'> & { taxIdMasked: string };
    };

/**
 * Lo que la página enseña antes de pagar: los niveles con su categoría actual marcada y sus datos de facturación para corregirlos (`L-079`). Solo lo ve quien tiene el
 * enlace, que llega a su email; el NIF, tapado.
 */
export async function loadRenewalOffer(db: KorumPrismaClient, secret: string, slug: string, token: string, keyring: Keyring, now: Date = new Date()): Promise<RenewalOffer> {
  const found = await findRenewable(db, secret, slug, token, now);
  if (found.status !== 'OK') return { status: found.status };
  const { sponsor } = found;
  const options = renewalOptions(sponsor.organization.sponsorTiersCents, sponsor.organization.sponsorFeeBps);
  // La categoría actual es la del año con sus ampliaciones (`categoryLevel` del año la guarda así).
  const proposed = tierForLevel(sponsor.organization.sponsorTiersCents, sponsor.categoryLevel);
  if (options.length === 0 || proposed === null) return { status: 'INVALID' };
  const taxId = sponsor.cifEnc ? openSponsorTaxId(keyring, { organizationId: sponsor.organizationId, cifEnc: sponsor.cifEnc, cifKeyVersion: sponsor.cifKeyVersion }) : '';
  return {
    status: 'OK',
    organizationName: sponsor.organization.name,
    holder: sponsor.organization.legalName,
    name: sponsor.name,
    level: sponsor.categoryLevel,
    options,
    proposedTierCents: proposed,
    newExpiresAt: renewalExpiry(sponsor.expiresAt, now).toISOString(),
    rule: isForProfitSchool(sponsor.organization.legalForm) ? 'FUND' : sponsor.organization.sponsorRenewalRule,
    details: {
      businessName: sponsor.name,
      contactPerson: sponsor.contactPerson,
      phone: sponsor.phone,
      email: sponsor.email,
      address: sponsor.address,
      website: sponsor.website,
      billingName: sponsor.billingName,
      billingAddress: sponsor.billingAddress,
      taxIdMasked: taxId ? maskTaxId(taxId) : ''
    }
  };
}

export const renewalStartSchema = z.object({
  orgSlug: z.string().min(1).max(80),
  token: z.string().min(10).max(120),
  method: z.enum(CHECKOUT_METHODS),
  locale: z.enum(['es', 'ca', 'en']),
  terms: acceptedTermsSchema,
  /** Uno de los niveles de la entidad: el servidor lo comprueba (decisión 121). */
  tierCents: z.number().int().positive(),
  /** Sus datos de facturación, corregidos o como estaban (`L-079`). */
  details: z.unknown()
});

export type RenewalStart =
  | { status: 'REDIRECT'; url: string }
  | { status: 'TERMS_CHANGED'; terms: PaymentTermsOffer }
  | { status: 'INVALID_FIELD'; field: RenewalInvalidField }
  | { status: 'INVALID' | 'EXPIRED' | 'RENEWED' | 'RATE_LIMITED' | 'UNAVAILABLE' };

export async function startSponsorRenewal(deps: CheckoutDeps, raw: unknown, context: CheckoutRequestContext): Promise<RenewalStart> {
  const parsed = renewalStartSchema.safeParse(raw);
  if (!parsed.success) return { status: 'INVALID' };
  const input = parsed.data;
  const details = renewalDetailsSchema.safeParse(input.details);
  if (!details.success) return { status: 'INVALID_FIELD', field: renewalInvalidField(input.details) };
  const now = deps.now ?? new Date();
  if (!(await reserveAttempt(deps.db, `${CHECKOUT_RULE.prefix}${hashIpSubnet(deps.hmacSecret, context.ip)}`, CHECKOUT_RULE, now))) return { status: 'RATE_LIMITED' };
  const terms = await checkAcceptedTerms(deps.db, 'SPONSOR', input.locale, input.terms);
  if (terms.status === 'UNAVAILABLE') return { status: 'UNAVAILABLE' };
  if (terms.status === 'CHANGED') return { status: 'TERMS_CHANGED', terms: terms.terms };
  const found = await findRenewable(deps.db, deps.hmacSecret, input.orgSlug, input.token, now);
  if (found.status !== 'OK') return { status: found.status };
  const { sponsor } = found;
  // El cobro necesita una campaña de referencia (la hucha a la que se asocia el pedido): la activa que cierra antes o, si no hay, la del año anterior. Un colegio
  // con ánimo de lucro no tiene campañas (Sprint 5.22b, decisión 244): su último evento o venta de vales, o la del cobro del año anterior; y el patrocinio no es
  // de ninguna campaña.
  const forProfit = isForProfitSchool(sponsor.organization.legalForm);
  const previousAnchor = forProfit ? (await deps.db.contribution.findFirst({ where: { sponsorId: sponsor.id }, select: { initiativeId: true } }))?.initiativeId ?? null : sponsor.initiativeId;
  const anchor = forProfit
    ? ((await entitySponsorshipAnchor(deps.db, sponsor.organizationId)) ?? previousAnchor)
    : ((await deps.db.initiative.findFirst({ where: { organizationId: sponsor.organizationId, status: 'FUNDRAISING', format: 'BUDGET', closesAt: { gt: now } }, orderBy: [{ closesAt: 'asc' }, { id: 'asc' }], select: { id: true } }))?.id ?? previousAnchor);
  if (anchor === null) return { status: 'UNAVAILABLE' };

  const tiers = sponsor.organization.sponsorTiersCents;
  if (!tiers.includes(input.tierCents)) return { status: 'INVALID' };
  const charge = calculateSponsorCharge(input.tierCents, sponsor.organization.sponsorFeeBps, 'ADVERTISING');
  const { level, rank } = sponsorLevelOf(charge.amountCents, tiers);
  // Un NIF nuevo solo si lo escribió: si no, el del año anterior. Mal formado, se le dice en su campo.
  let taxIdFields: { cifEnc: string | null; cifKeyVersion: number | null; cifHmac: string | null } = { cifEnc: sponsor.cifEnc, cifKeyVersion: sponsor.cifKeyVersion, cifHmac: sponsor.cifHmac };
  if (details.data.taxId !== '') {
    try {
      taxIdFields = { ...sealSponsorTaxId(deps.keyring, sponsor.organizationId, details.data.taxId), cifHmac: sponsorTaxIdHmac(deps.hmacSecret, sponsor.organizationId, details.data.taxId) };
    } catch (error) {
      if (error instanceof InvalidTaxIdError) return { status: 'INVALID_FIELD', field: 'taxId' };
      throw error;
    }
  }
  const order = newRenewalOrder();
  await inTransaction(deps.db, async (tx) => {
    // Un pedido de renovación sin pagar del mismo año se da por abandonado (si al final llega su cobro, renueva el año siguiente: Sprint 4.2f).
    await tx.contribution.updateMany({ where: { status: 'PENDING', type: 'SPONSORSHIP', sponsor: { renewedFromId: sponsor.id } }, data: { status: 'FAILED' } });
    const renewal = await tx.sponsor.create({
      data: {
        organizationId: sponsor.organizationId,
        initiativeId: forProfit ? null : anchor,
        renewedFromId: sponsor.id,
        // Los datos que ha visto y, si quiso, corregido en la página (`L-079`).
        name: details.data.businessName,
        ...taxIdFields,
        contactPerson: details.data.contactPerson,
        phone: details.data.phone,
        email: details.data.email,
        address: details.data.address,
        website: details.data.website,
        billingName: details.data.billingName,
        billingAddress: details.data.billingAddress,
        logoFileId: sponsor.logoFileId,
        sector: sponsor.sector,
        // La categoría del nivel que eligió (decisión 121): las ampliaciones del año anterior no se renuevan solas.
        categoryLevel: level,
        tierRank: rank,
        tierLabel: `Patrocinio íntegro ${formatCents(charge.amountCents, 'es')} (+${formatCents(charge.feeCents, 'es')} gestión)`,
        amountCents: charge.amountCents,
        feeGeneratedCents: charge.feeCents,
        mode: 'ADVERTISING',
        entityVatCents: charge.entityVatCents,
        // Una renovación no es una bolsa Matching 2x: su dinero se coloca con la regla de la entidad.
        isMatchingPool: false,
        promo: sponsor.promo,
        code: sponsor.code,
        // Quien renueva por invitación (sin «renovar cada año») sigue igual: el año que viene no recibe avisos sin otra invitación.
        autoRenew: sponsor.autoRenew,
        // Quien se dio de baja de los emails de renovación sigue de baja en su año nuevo (decisión 122).
        renewalOptOutAt: sponsor.renewalOptOutAt,
        status: 'PENDING',
        expiresAt: renewalExpiry(sponsor.expiresAt, now)
      },
      select: { id: true }
    });
    const contribution = await tx.contribution.create({
      data: {
        organizationId: sponsor.organizationId,
        initiativeId: anchor,
        sponsorId: renewal.id,
        guestEmail: details.data.email,
        locale: input.locale,
        fiscalYear: spanishFiscalYear(now),
        type: 'SPONSORSHIP',
        amountCents: charge.amountCents,
        totalChargedCents: charge.totalChargedCents,
        paymentMethod: input.method,
        paycometOrder: order,
        status: 'PENDING',
        createdAt: now
      },
      select: { id: true }
    });
    await recordPaymentAcceptance(tx, { contributionId: contribution.id, userId: null, terms: terms.terms, now });
  });
  // La vuelta de Paycomet lleva a la propia renovación, con la firma del pedido (no a una campaña: la renovación no va a una concreta).
  const returnUrl = `${absoluteUrl(input.locale, sponsorRenewalPath(input.orgSlug))}?${new URLSearchParams({ pedido: order, sig: signCheckoutResult(deps.hmacSecret, order) }).toString()}`;
  const url = await startHostedRedirect(deps.provider, deps.hmacSecret, { order, totalChargedCents: charge.totalChargedCents, method: input.method, orgSlug: input.orgSlug, initiativeId: anchor, locale: input.locale, ip: context.ip, returnUrl });
  if (url) return { status: 'REDIRECT', url };
  await deps.db.contribution.updateMany({ where: { paycometOrder: order, status: 'PENDING' }, data: { status: 'FAILED' } });
  return { status: 'UNAVAILABLE' };
}

/** Resultado de un pago de renovación, para quien vuelve de la página de pago con la firma de su pedido. */
export async function loadRenewalResult(db: KorumPrismaClient, slug: string, order: string) {
  return db.contribution.findFirst({
    where: { paycometOrder: order, type: 'SPONSORSHIP', sponsor: { renewedFromId: { not: null } }, organization: { slug, archivedAt: null } },
    select: { status: true, sponsor: { select: { name: true, categoryLevel: true, expiresAt: true, status: true, duplicateHeldUntil: true } } }
  });
}
