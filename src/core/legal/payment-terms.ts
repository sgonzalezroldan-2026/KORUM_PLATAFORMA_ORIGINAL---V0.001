import { z } from 'zod';
import { LEGAL_LOCALES, type LegalDocument, type LegalLocale } from './legal-catalog';

/**
 * Aceptación de las condiciones en cada pago (Sprint 5.15, decisión 48; `docs/legal/primeras-capas.md` §1, §2 y §7). Funciones puras, sin dependencias de
 * servidor: las comparten el pago (servidor), el formulario (navegador) y las pruebas.
 *
 * - **Qué texto acepta cada pago:** una donación, las condiciones de uso; entradas y vales, las suyas; la aportación mensual de Mi Hucha, las suyas; el pago
 *   de un comercio (patrocinio, donación, ampliación o renovación), las condiciones para comercios (Sprint 5.16b, `L-088`).
 * - **Lo que envía el navegador:** la casilla marcada y la versión (con su idioma) que tenía delante. El servidor la compara con la vigente: si cambió mientras
 *   se pagaba, no se cobra y se pide volver a marcarla.
 * - **Quién vende** en entradas y vales: una empresa o una entidad sin ánimo de lucro, según la forma jurídica declarada en el alta (sin casilla nueva).
 */

export type PaymentTermsKind = 'DONATION' | 'TICKET' | 'VOUCHER' | 'PLEDGE' | 'SPONSOR';

export const PAYMENT_TERMS_DOCUMENT: Readonly<Record<PaymentTermsKind, LegalDocument>> = {
  DONATION: 'terminos',
  TICKET: 'condiciones-entradas-y-vales',
  VOUCHER: 'condiciones-entradas-y-vales',
  PLEDGE: 'condiciones-aportacion-mensual',
  SPONSOR: 'condiciones-comercios'
};

/** La versión que tiene delante quien paga: la vigente en su idioma o, sin traducción al día, la del castellano (decisión 85). */
export interface PaymentTermsOffer {
  document: LegalDocument;
  version: string;
  locale: LegalLocale;
}

const VERSION = /^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/;

/** La casilla marcada y la versión aceptada. Sin la casilla no se paga (lo comprueba el servidor, no solo el navegador). */
export const acceptedTermsSchema = z.object({
  accepted: z.literal(true),
  version: z.string().regex(VERSION),
  locale: z.enum(LEGAL_LOCALES)
});
export type AcceptedTerms = z.infer<typeof acceptedTermsSchema>;

/** Lo aceptado coincide con lo vigente: mismo texto, misma versión y mismo idioma. */
export const sameTerms = (accepted: Pick<AcceptedTerms, 'version' | 'locale'>, current: Pick<PaymentTermsOffer, 'version' | 'locale'>): boolean =>
  accepted.version === current.version && accepted.locale === current.locale;

/** Quien vende en entradas y vales. */
export type SellerKind = 'COMPANY' | 'NONPROFIT';

/**
 * NIF de una sociedad anónima (`A`) o de responsabilidad limitada (`B`). Una sociedad anónima deportiva es una `A`: vende como empresa aunque se haya dado de alta
 * como entidad deportiva. Asociaciones y fundaciones (`G`), cooperativas (`F`) o congregaciones religiosas (`R`) no lo son.
 */
const COMPANY_NIF = /^[AB]\d/;

/**
 * Si quien vende es una empresa o una entidad sin ánimo de lucro (primeras capas §2). El titular de un colegio privado o concertado vende siempre como empresa; un
 * AMPA o AFA, un club, una fundación o una asociación, como entidad sin ánimo de lucro, salvo que su NIF sea el de una sociedad mercantil.
 */
export function sellerKindOf(organization: { legalForm: string; cif: string | null }): SellerKind {
  if (organization.legalForm === 'SCHOOL_OWNER') return 'COMPANY';
  const nif = organization.cif?.trim().toUpperCase() ?? '';
  return COMPANY_NIF.test(nif) ? 'COMPANY' : 'NONPROFIT';
}
