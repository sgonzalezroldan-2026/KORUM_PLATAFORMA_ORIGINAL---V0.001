import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { CHECKOUT_METHODS } from '@/core/checkout/checkout-limits';
import { bpsOf } from '@/core/finance/money';

/**
 * Reglas del patrocinio de comercios (Sprint 3.5, QA-F05; dos modos desde el Sprint 5.16a, decisión 23). Funciones puras: el servidor valida lo que
 * envía el navegador y recalcula la gestión, los IVA y el total; el comercio solo elige el nivel entre los que ofrece la entidad. Regla 02 §5: el 100 %
 * del nivel suma íntegro al proyecto y todo lo demás va **encima**: la gestión de KORUM (un porcentaje por modo, 15 % de partida) con su IVA y, solo en
 * modo publicidad, el IVA de la entidad sobre el nivel, que es de la entidad.
 */

/**
 * IVA del fee de gestión publicitaria (21 %). Suposición hasta que la asesoría fiscal lo confirme (skill de pagos §2: «el tipo y la base
 * del IVA los confirma la asesoría fiscal»); es el mismo tipo que usa la semilla y el predeterminado de `Invoice.taxRateBps`.
 */
export const SPONSOR_FEE_VAT_BPS = 2100;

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

export const sponsorshipInputSchema = z.object({
  orgSlug: z.string().min(1).max(80),
  initiativeId: z.number().int().positive(),
  locale: z.enum(['es', 'ca', 'en']),
  method: z.enum(CHECKOUT_METHODS),
  /** Uno de los niveles de la entidad: el servidor lo comprueba contra `Organization.sponsorTiersCents`. */
  tierCents: z.number().int().positive(),
  /** Destinar el patrocinio a la bolsa *Matching 2x* en lugar de sumarlo a la hucha. */
  matchingPool: z.boolean(),
  businessName: text(2, 120),
  taxId: text(5, 20),
  contactPerson: text(2, 120),
  phone: text(6, 30).regex(/^[+\d][\d\s().-]{5,}$/),
  email: z.email().max(254),
  /** Tipo de negocio (panadería, librería…): opcional. */
  sector: z.string().trim().max(80),
  /** Ventaja para las familias: opcional. */
  promo: z.string().trim().max(140),
  promoCode: z.string().trim().max(30).regex(/^[A-Za-z0-9_-]*$/),
  autoRenew: z.boolean(),
  /** Provincia del domicilio fiscal (código del Modelo 182). Solo la usa un comercio que dona a una entidad con la Ley 49/2002 acreditada. */
  provinceCode: z.string().regex(/^\d{2}$/).optional(),
  /** El modo que tenía delante quien paga: si la entidad lo cambió mientras rellenaba, el importe ya no es el que vio (auditoría de seguridad del 5.16a, H7). */
  expectedMode: z.enum(['DONATION', 'ADVERTISING']).optional()
});

export type SponsorshipInput = z.infer<typeof sponsorshipInputSchema>;

export type SponsorshipInvalidField = 'form' | 'email' | 'taxId' | 'phone' | 'tier' | 'matching';

/** Primer campo que falla, para que el formulario lleve el foco a él. */
export function sponsorshipInvalidField(raw: unknown): SponsorshipInvalidField {
  const result = sponsorshipInputSchema.safeParse(raw);
  if (result.success) return 'form';
  const path = result.error.issues[0]?.path[0];
  if (path === 'email') return 'email';
  if (path === 'taxId') return 'taxId';
  if (path === 'phone') return 'phone';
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
