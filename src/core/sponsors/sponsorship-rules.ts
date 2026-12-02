import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { CHECKOUT_METHODS } from '@/core/checkout/checkout-limits';
import { bpsOf } from '@/core/finance/money';
import { KORUM_VAT_BPS } from '@/core/finance/vat';
import { acceptedTermsSchema } from '@/core/legal/payment-terms';
import { hasLinkInAddress, hasLinkOrAddress } from '@/core/security/link-text';

/**
 * Reglas del patrocinio de comercios (Sprint 3.5, QA-F05; dos modos desde el Sprint 5.16a, decisión 23). Funciones puras: el servidor valida lo que
 * envía el navegador y recalcula la gestión, los IVA y el total; el comercio solo elige el nivel entre los que ofrece la entidad. Regla 02 §5: el 100 %
 * del nivel suma íntegro al proyecto y todo lo demás va **encima**: la gestión de KORUM (un porcentaje por modo, 15 % de partida) con su IVA y, solo en
 * modo publicidad, el IVA de la entidad sobre el nivel, que es de la entidad.
 */

/**
 * IVA de la gestión de comercios: el tipo general de KORUM (`KORUM_VAT_BPS`, 21 %), que aquí va **encima** de la gestión y no dentro; es el mismo tipo que usa la
 * semilla y el predeterminado de `Invoice.taxRateBps`.
 */
export const SPONSOR_FEE_VAT_BPS = KORUM_VAT_BPS;

/**
 * IVA de la entidad sobre el nivel en modo publicidad (21 %, el general de un servicio de publicidad). Lo paga el comercio encima del nivel y la
 * entidad lo recibe en su Fondo de actividades al admitirlo; lo declara ella (decisión 23 y decisión del promotor del 2026-11-27).
 */
export const ENTITY_VAT_BPS = 2100;

export type SponsorMode = 'DONATION' | 'ADVERTISING';

/** La gestión de KORUM que corresponde al modo: la de donación o la de publicidad (las dos en el motor de reglas y en la ficha 360º). */
export function sponsorFeeBpsFor(organization: { sponsorFeeBps: number; sponsorDonationFeeBps: number }, mode: SponsorMode): number {
  return mode === 'DONATION' ? organization.sponsorDonationFeeBps : organization.sponsorFeeBps;
}

/** Meses que dura el distintivo de «Comercio amigo» desde el pago. */
export const SPONSORSHIP_MONTHS = 12;

export type SponsorLevel = 'ORO' | 'PLATA' | 'BRONCE';

/** Orden estricto del directorio público: ORO > PLATA > BRONCE (QA-F05). */
export const SPONSOR_LEVEL_RANK: Record<SponsorLevel, number> = { ORO: 3, PLATA: 2, BRONCE: 1 };

/**
 * Categoría según lo aportado y los niveles de la entidad: llegar al nivel más alto es ORO; llegar al del medio (con tres niveles), PLATA; lo demás,
 * BRONCE (como en el prototipo, `confirmSponsorship`, para un solo pago). Con menos de tres niveles, el mayor sigue siendo ORO. Desde el Sprint 5.16a
 * vale también para la suma de un año con sus ampliaciones (decisión 25): 250 € + 250 € con niveles de 100, 250 y 500 € es ORO.
 */
export function sponsorLevelOf(totalCents: number, tiersCents: readonly number[]): { level: SponsorLevel; rank: number } {
  const sorted = [...tiersCents].sort((a, b) => a - b);
  const top = sorted.at(-1) ?? totalCents;
  const middle = sorted.length >= 3 ? sorted[sorted.length - 2] : undefined;
  const level: SponsorLevel = totalCents >= top ? 'ORO' : middle !== undefined && totalCents >= middle ? 'PLATA' : 'BRONCE';
  return { level, rank: SPONSOR_LEVEL_RANK[level] };
}

export interface SponsorCharge {
  /** Lo que llega íntegro a la iniciativa (o a su bolsa Matching 2x). */
  amountCents: number;
  /** IVA de la entidad sobre el nivel: solo en modo publicidad (0 en donación). */
  entityVatCents: number;
  /** Gestión de KORUM, encima del importe. */
  feeCents: number;
  /** IVA de la gestión. */
  vatCents: number;
  /** Lo que cobra Paycomet al comercio. */
  totalChargedCents: number;
}

/** Lo que paga el comercio: el nivel íntegro, el IVA de la entidad (solo en publicidad), la gestión de KORUM y su IVA. Todo en céntimos enteros. */
export function calculateSponsorCharge(amountCents: number, feeBps: number, mode: SponsorMode): SponsorCharge {
  const entityVatCents = mode === 'ADVERTISING' ? bpsOf(amountCents, ENTITY_VAT_BPS) : 0;
  const feeCents = bpsOf(amountCents, feeBps);
  const vatCents = bpsOf(feeCents, SPONSOR_FEE_VAT_BPS);
  return { amountCents, entityVatCents, feeCents, vatCents, totalChargedCents: amountCents + entityVatCents + feeCents + vatCents };
}

/** Ordena el directorio: primero el nivel más alto; a igual nivel, el más antiguo (no se premia por pagar a última hora). */
export function sortSponsorsByLevel<T extends { tierRank: number; id: number }>(sponsors: readonly T[]): T[] {
  return [...sponsors].sort((a, b) => b.tierRank - a.tierRank || a.id - b.id);
}

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** Sin enlaces, webs ni emails: el nombre y el contacto viajan en emails de KORUM y el nombre se publica sin moderar (auditoría de seguridad del 5.16b, H1). */
const plainText = (min: number, max: number) => text(min, max).refine((value) => !hasLinkOrAddress(value), { message: 'links' });
/** Una dirección postal: admite abreviaturas con punto («Avda.Diagonal»), no webs ni emails. */
const postalAddress = (min: number, max: number) => text(min, max).refine((value) => !hasLinkInAddress(value), { message: 'links' });

/** Longitud máxima de la página web del comercio, ya con `https://`. */
export const SPONSOR_WEBSITE_MAX = 200;

/**
 * La página web del comercio (Sprint 5.16b, decisión 52), tal como la escribe («www.ferreteriasol.es», «ferreteriasol.es» o con `https://`): se le añade
 * `https://` si no lo lleva y solo se admite un dominio con punto, sin espacios ni credenciales. `''` si la deja vacía; `null` si no es una web. Nunca otro
 * esquema que `http(s)`: el panel la enseña como enlace.
 */
export function normalizeWebsite(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (/\s/.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? null : `https://${trimmed}`;
  if (candidate === null) return null;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return null;
  if (!/^[a-z\d-]+(\.[a-z\d-]+)+$/i.test(url.hostname)) return null;
  const normalized = url.href.replace(/\/$/, '');
  return normalized.length <= SPONSOR_WEBSITE_MAX ? normalized : null;
}

export const sponsorshipInputSchema = z.object({
  orgSlug: z.string().min(1).max(80),
  initiativeId: z.number().int().positive(),
  locale: z.enum(['es', 'ca', 'en']),
  method: z.enum(CHECKOUT_METHODS),
  /** Uno de los niveles de la entidad: el servidor lo comprueba contra `Organization.sponsorTiersCents`. */
  tierCents: z.number().int().positive(),
  /** Destinar el patrocinio a la bolsa *Matching 2x* en lugar de sumarlo a la hucha. */
  matchingPool: z.boolean(),
  businessName: plainText(2, 120),
  taxId: text(5, 20),
  contactPerson: plainText(2, 120),
  phone: text(6, 30).regex(/^[+\d][\d\s().-]{5,}$/),
  email: z.email().max(254),
  /** Dirección del comercio (calle, número, código postal y localidad): obligatoria en los dos modos (decisión 114). La ve la entidad. */
  address: postalAddress(5, 200),
  /** Página web, opcional: se normaliza con `normalizeWebsite` (`''` si no hay). */
  website: z.string().max(SPONSOR_WEBSITE_MAX).transform((value, context) => {
    const normalized = normalizeWebsite(value);
    if (normalized === null) {
      context.addIssue({ code: 'custom', message: 'website' });
      return z.NEVER;
    }
    return normalized;
  }).default(''),
  /** Solo en publicidad y solo si son distintos: razón social y domicilio fiscal de la factura que emite la entidad (primeras capas §3). */
  billingName: z.string().trim().max(120).refine((value) => !hasLinkOrAddress(value), { message: 'links' }).default(''),
  billingAddress: z.string().trim().max(200).refine((value) => !hasLinkInAddress(value), { message: 'links' }).default(''),
  /** Tipo de negocio (panadería, librería…): opcional. */
  sector: z.string().trim().max(80),
  /** Ventaja para las familias: opcional. */
  promo: z.string().trim().max(140),
  promoCode: z.string().trim().max(30).regex(/^[A-Za-z0-9_-]*$/),
  autoRenew: z.boolean(),
  /** Provincia del domicilio fiscal (código del Modelo 182). Solo la usa un comercio que dona a una entidad con la Ley 49/2002 acreditada. */
  provinceCode: z.string().regex(/^\d{2}$/).optional(),
  /** El modo que tenía delante quien paga: si la entidad lo cambió mientras rellenaba, el importe ya no es el que vio (auditoría de seguridad del 5.16a, H7). */
  expectedMode: z.enum(['DONATION', 'ADVERTISING']).optional(),
  /** La casilla de las condiciones para comercios y la versión que tenía delante (Sprint 5.16b, `L-088`). Sin ella no se paga. */
  terms: acceptedTermsSchema
});

export type SponsorshipInput = z.infer<typeof sponsorshipInputSchema>;

export type SponsorshipInvalidField = 'form' | 'email' | 'taxId' | 'phone' | 'address' | 'website' | 'links' | 'tier' | 'matching' | 'terms';

/** Primer campo que falla, para que el formulario lleve el foco a él. */
export function sponsorshipInvalidField(raw: unknown): SponsorshipInvalidField {
  const result = sponsorshipInputSchema.safeParse(raw);
  if (result.success) return 'form';
  const issue = result.error.issues[0];
  const path = issue?.path[0];
  if (issue?.message === 'links') return 'links';
  if (path === 'email') return 'email';
  if (path === 'taxId') return 'taxId';
  if (path === 'phone') return 'phone';
  if (path === 'address') return 'address';
  if (path === 'website') return 'website';
  if (path === 'terms') return 'terms';
  if (path === 'tierCents') return 'tier';
  return 'form';
}

/** Pedido de un patrocinio: aleatorio, sin datos del comercio. Las donaciones usan `KD` y las entradas `KT`. */
export function newSponsorshipOrder(): string {
  return `KS${randomBytes(8).toString('hex').toUpperCase()}`;
}

/** Fin de la vigencia: doce meses naturales desde el pago. */
export function sponsorshipExpiry(paidAt: Date): Date {
  const expiry = new Date(paidAt);
  expiry.setUTCMonth(expiry.getUTCMonth() + SPONSORSHIP_MONTHS);
  return expiry;
}
