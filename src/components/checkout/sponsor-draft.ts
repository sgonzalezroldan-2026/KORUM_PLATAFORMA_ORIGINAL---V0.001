import type { CheckoutMethod } from '@/core/checkout/checkout-limits';
import type { PaymentTermsOffer } from '@/core/legal/payment-terms';
import { sponsorLevelOf } from '@/core/sponsors/sponsor-pricing';

/**
 * Lo que el comercio va escribiendo en la pestaña «Soy comercio local» y cómo se recupera tras un pago rechazado (QA-F10). Sin React, para
 * probarlo aparte. Se guarda en `sessionStorage` (solo esta pestaña) antes de ir a pagar; **el CIF o NIF nunca se guarda en el navegador**: si
 * hace falta, se vuelve a pedir.
 */

export interface SponsorOffer {
  /** Niveles de la entidad de menor a mayor: Bronce, Plata y Oro. */
  tiersCents: number[];
  /** Gestión de KORUM del modo de la entidad, en puntos básicos (1500 = 15 %). */
  feeBps: number;
  /** Modo de la entidad (Sprint 5.16a): en publicidad el comercio paga además el IVA de la entidad; en donación no hay ventaja, cartel ni renovación. */
  mode: 'DONATION' | 'ADVERTISING';
  /** Donación a una entidad con la Ley 49/2002 acreditada: se pide la provincia del domicilio fiscal para el Modelo 182. */
  certificate: boolean;
  /** Falso si la iniciativa ya tiene bolsa Matching 2x (activa o pendiente de aprobar). */
  matchingAvailable: boolean;
  /** Las condiciones para comercios vigentes (Sprint 5.16b, `L-088`): sin ellas no se paga. */
  terms: PaymentTermsOffer | null;
}

export interface SponsorDraft {
  tierCents: number;
  matchingPool: boolean;
  businessName: string;
  contactPerson: string;
  phone: string;
  email: string;
  /** Dirección del comercio (decisión 114: obligatoria). */
  address: string;
  /** Página web, opcional. */
  website: string;
  /** Solo en publicidad y solo si son distintos: razón social y domicilio fiscal de la factura de la entidad. */
  billingName: string;
  billingAddress: string;
  sector: string;
  promo: string;
  promoCode: string;
  autoRenew: boolean;
  /** Provincia del domicilio fiscal (solo en donación con certificado); vacía si no la elige. */
  provinceCode: string;
}

/** El nivel sugerido (⭐) es el del medio: Plata. */
export function suggestedTier(offer: SponsorOffer): number {
  const sorted = [...offer.tiersCents].sort((a, b) => a - b);
  return sorted.find((cents) => sponsorLevelOf(cents, sorted).level === 'PLATA') ?? sorted[0] ?? 0;
}

export function initialSponsorDraft(offer: SponsorOffer): SponsorDraft {
  return { tierCents: suggestedTier(offer), matchingPool: false, businessName: '', contactPerson: '', phone: '', email: '', address: '', website: '', billingName: '', billingAddress: '', sector: '', promo: '', promoCode: '', autoRenew: false, provinceCode: '' };
}

const storageKey = (initiativeId: number) => `korum:sponsor:${initiativeId}`;

export function saveSponsorDraft(initiativeId: number, draft: SponsorDraft): void {
  try {
    window.sessionStorage.setItem(storageKey(initiativeId), JSON.stringify(draft));
  } catch {
    // Sin almacenamiento el pago sigue funcionando: solo se pierde la recuperación.
  }
}

/** Recupera el borrador comprobando cada campo: lo guardado podría ser de otra versión o estar manipulado. */
export function loadSponsorDraft(initiativeId: number, offer: SponsorOffer): SponsorDraft | null {
  let raw: unknown;
  try {
    raw = JSON.parse(window.sessionStorage.getItem(storageKey(initiativeId)) ?? 'null');
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const base = initialSponsorDraft(offer);
  const text = (key: string, max: number) => (typeof value[key] === 'string' ? (value[key] as string).slice(0, max) : '');
  return {
    tierCents: typeof value.tierCents === 'number' && offer.tiersCents.includes(value.tierCents) ? value.tierCents : base.tierCents,
    matchingPool: offer.matchingAvailable && value.matchingPool === true,
    businessName: text('businessName', 120),
    contactPerson: text('contactPerson', 120),
    phone: text('phone', 30),
    email: text('email', 254),
    address: text('address', 200),
    website: text('website', 200),
    billingName: text('billingName', 120),
    billingAddress: text('billingAddress', 200),
    sector: text('sector', 80),
    promo: text('promo', 140),
    promoCode: text('promoCode', 30),
    autoRenew: value.autoRenew === true,
    provinceCode: typeof value.provinceCode === 'string' && /^\d{2}$/.test(value.provinceCode) ? value.provinceCode : ''
  };
}

export function clearSponsorDraft(initiativeId: number): void {
  try {
    window.sessionStorage.removeItem(storageKey(initiativeId));
  } catch {
    // Sin almacenamiento no se guardó nada.
  }
}

/**
 * La petición que se envía al servidor. `termsAccepted` es la casilla de las condiciones para comercios: marcada, va con la versión que se tenía delante; sin
 * marcar, no se envía y el servidor no cobra.
 */
export function buildSponsorPayload(input: { orgSlug: string; initiativeId: number | null; locale: 'es' | 'ca' | 'en'; method: CheckoutMethod; draft: SponsorDraft; taxId: string; offer: SponsorOffer; termsAccepted: boolean }) {
  const { draft, offer } = input;
  const donation = offer.mode === 'DONATION';
  return {
    orgSlug: input.orgSlug,
    initiativeId: input.initiativeId,
    locale: input.locale,
    method: input.method,
    tierCents: draft.tierCents,
    matchingPool: draft.matchingPool,
    businessName: draft.businessName.trim(),
    taxId: input.taxId.trim(),
    contactPerson: draft.contactPerson.trim(),
    phone: draft.phone.trim(),
    email: draft.email.trim(),
    address: draft.address.trim(),
    website: draft.website.trim(),
    // La razón social y el domicilio fiscal distintos solo los usa la factura de la entidad, en publicidad.
    billingName: donation ? '' : draft.billingName.trim(),
    billingAddress: donation ? '' : draft.billingAddress.trim(),
    sector: draft.sector.trim(),
    // Un comercio que dona no tiene ventaja ni renovación (decisión 23): no se envían aunque el borrador los guarde.
    promo: donation ? '' : draft.promo.trim(),
    promoCode: donation ? '' : draft.promoCode.trim(),
    autoRenew: !donation && draft.autoRenew,
    ...(donation && offer.certificate && draft.provinceCode ? { provinceCode: draft.provinceCode } : {}),
    expectedMode: offer.mode,
    terms: input.termsAccepted && offer.terms ? { accepted: true as const, version: offer.terms.version, locale: offer.terms.locale } : null
  };
}
