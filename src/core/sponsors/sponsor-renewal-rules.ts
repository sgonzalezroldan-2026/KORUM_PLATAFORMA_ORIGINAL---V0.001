import { z } from 'zod';
import { calculateSponsorCharge, sponsorLevelOf, sponsorshipInputSchema, type SponsorCharge, type SponsorLevel } from './sponsorship-rules';

/**
 * Lo que el comercio elige y corrige al renovar (Sprint 5.16c). Funciones puras: el servicio lee el enlace, comprueba los niveles de la entidad y cobra.
 *
 * - **Categoría (decisión 121):** la renovación ofrece los niveles de la entidad con su **categoría actual** ya marcada, la del año con sus ampliaciones (100 € de
 *   Bronce y 150 € de ampliación son Plata, y se propone la Plata). Puede subir o bajar.
 * - **Datos de facturación (`L-079`, RGPD art. 5.1.d):** la página enseña los del año anterior y deja corregirlos. El NIF se enseña tapado y solo se cambia si se
 *   escribe otro.
 */

/** Los niveles de la entidad, de menor a mayor, sin repetidos. */
export const sortedTiers = (tiersCents: readonly number[]): number[] => [...new Set(tiersCents)].filter((tier) => Number.isSafeInteger(tier) && tier > 0).sort((a, b) => a - b);

/** El nivel que corresponde a una categoría (el primero que la alcanza). Sin ninguno, el más alto. */
export function tierForLevel(tiersCents: readonly number[], level: SponsorLevel): number | null {
  const tiers = sortedTiers(tiersCents);
  if (tiers.length === 0) return null;
  return tiers.find((tier) => sponsorLevelOf(tier, tiers).level === level) ?? tiers.at(-1) ?? null;
}

export interface RenewalLevelOption extends SponsorCharge {
  level: SponsorLevel;
}

/** Cada nivel con lo que pagaría (nivel, IVA de la entidad, gestión y su IVA). Una renovación siempre es de publicidad. */
export function renewalOptions(tiersCents: readonly number[], feeBps: number): RenewalLevelOption[] {
  const tiers = sortedTiers(tiersCents);
  return tiers.map((tier) => ({ level: sponsorLevelOf(tier, tiers).level, ...calculateSponsorCharge(tier, feeBps, 'ADVERTISING') }));
}

/** NIF tapado salvo sus tres últimos caracteres («•••••123X»), para que el comercio lo reconozca sin enseñarlo entero a quien tenga el enlace. */
export function maskTaxId(taxId: string): string {
  const compact = taxId.replace(/[\s.-]/g, '');
  if (compact.length <= 3) return '•••';
  return `${'•'.repeat(Math.min(6, compact.length - 3))}${compact.slice(-3)}`;
}

/** Los datos que el comercio puede corregir al renovar: los mismos campos y reglas que en su primer pago. El NIF, vacío si no cambia. */
export const renewalDetailsSchema = sponsorshipInputSchema.pick({ businessName: true, contactPerson: true, phone: true, email: true, address: true, website: true, billingName: true, billingAddress: true }).extend({
  taxId: z
    .string()
    .trim()
    .max(20)
    .refine((value) => value === '' || value.length >= 5, { message: 'taxId' })
    .default('')
});

export type RenewalDetails = z.infer<typeof renewalDetailsSchema>;

export type RenewalInvalidField = 'email' | 'taxId' | 'phone' | 'address' | 'website' | 'links' | 'form';

/** Primer campo que falla, para llevar el foco a él. */
export function renewalInvalidField(raw: unknown): RenewalInvalidField {
  const result = renewalDetailsSchema.safeParse(raw);
  if (result.success) return 'form';
  const issue = result.error.issues[0];
  const path = issue?.path[0];
  if (issue?.message === 'links') return 'links';
  if (path === 'email' || path === 'taxId' || path === 'phone' || path === 'address' || path === 'website') return path;
  return 'form';
}
