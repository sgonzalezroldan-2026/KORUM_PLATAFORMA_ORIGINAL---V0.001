import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { CHECKOUT_METHODS } from '@/core/checkout/checkout-limits';
import { acceptedTermsSchema } from '@/core/legal/payment-terms';
import { hasLinkInAddress, hasLinkOrAddress } from '@/core/security/link-text';
import { normalizeWebsite, SPONSOR_WEBSITE_MAX } from './sponsor-pricing';

/**
 * Validación del pago de un comercio y su número de pedido (Sprint 3.5; dos modos desde el 5.16a). Lo puro (niveles, gestión e IVA, web, vigencia)
 * vive en `sponsor-pricing.ts`, que el navegador importa sin `zod` ni `node:crypto`, y se reexporta aquí para el servidor.
 */
export * from './sponsor-pricing';

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** Sin enlaces, webs ni emails: el nombre y el contacto viajan en emails de KORUM y el nombre se publica sin moderar (auditoría de seguridad del 5.16b, H1). */
const plainText = (min: number, max: number) => text(min, max).refine((value) => !hasLinkOrAddress(value), { message: 'links' });
/** Una dirección postal: admite abreviaturas con punto («Avda.Diagonal»), no webs ni emails. */
const postalAddress = (min: number, max: number) => text(min, max).refine((value) => !hasLinkInAddress(value), { message: 'links' });

export const sponsorshipInputSchema = z.object({
  orgSlug: z.string().min(1).max(80),
  /** La campaña que patrocina, o `null` para patrocinar a un colegio con ánimo de lucro sin campaña: va a su Fondo de actividades (Sprint 5.22b, decisión 244). */
  initiativeId: z.number().int().positive().nullable(),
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
