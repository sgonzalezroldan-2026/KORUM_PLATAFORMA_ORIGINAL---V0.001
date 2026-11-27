import { isLegalLocale, type LegalLocale } from '@/core/legal/legal-catalog';
import { PAYMENT_TERMS_DOCUMENT, sameTerms, type AcceptedTerms, type PaymentTermsKind, type PaymentTermsOffer } from '@/core/legal/payment-terms';
import type { Db } from '@/lib/db';
import { resolveLegalVersion } from './legal-archive.service';

/**
 * Las condiciones de cada pago (Sprint 5.15, decisión 48): cuál tiene delante quien paga, si lo que aceptó sigue vigente y qué se guarda con el pago. La aceptación
 * apunta al archivo de textos legales (clave foránea): no se puede guardar una versión que no esté publicada.
 */

/** La versión vigente de las condiciones de un pago en el idioma de quien paga. `null` si no hay ninguna publicada: entonces no se cobra. */
export async function currentPaymentTerms(db: Db, kind: PaymentTermsKind, locale: LegalLocale): Promise<PaymentTermsOffer | null> {
  const document = PAYMENT_TERMS_DOCUMENT[kind];
  const version = await resolveLegalVersion(db, document, locale);
  return version ? { document, version: version.version, locale: version.locale } : null;
}

export type TermsCheck = { status: 'OK'; terms: PaymentTermsOffer } | { status: 'UNAVAILABLE' } | { status: 'CHANGED'; terms: PaymentTermsOffer };

/**
 * Comprueba lo aceptado contra lo vigente. Sin condiciones publicadas no se cobra (`UNAVAILABLE`); si se publicó otra versión mientras la persona pagaba, tampoco: se
 * le enseña la nueva y vuelve a marcar la casilla (`CHANGED`).
 */
export async function checkAcceptedTerms(db: Db, kind: PaymentTermsKind, locale: LegalLocale, accepted: AcceptedTerms): Promise<TermsCheck> {
  const terms = await currentPaymentTerms(db, kind, locale);
  if (!terms) return { status: 'UNAVAILABLE' };
  return sameTerms(accepted, terms) ? { status: 'OK', terms } : { status: 'CHANGED', terms };
}

/** Guarda con el pago la versión aceptada y el momento (una aceptación por pago). La cuenta, si la hay; sin cuenta, el pago identifica a quien aceptó. */
export async function recordPaymentAcceptance(db: Db, input: { contributionId: number; userId: string | null; terms: PaymentTermsOffer; now: Date }): Promise<void> {
  await db.legalAcceptance.create({
    data: { userId: input.userId, organizationId: null, contributionId: input.contributionId, document: input.terms.document, locale: input.terms.locale, version: input.terms.version, source: 'pago', acceptedAt: input.now }
  });
}

/** Las condiciones que se aceptaron con un pago, para su recibo. `null` en un pago anterior al Sprint 5.15 (no había casilla). */
export async function acceptedTermsOf(db: Db, contributionId: number): Promise<{ version: string; locale: LegalLocale } | null> {
  const row = await db.legalAcceptance.findUnique({ where: { contributionId }, select: { version: true, locale: true } });
  return row && isLegalLocale(row.locale) ? { version: row.version, locale: row.locale } : null;
}
