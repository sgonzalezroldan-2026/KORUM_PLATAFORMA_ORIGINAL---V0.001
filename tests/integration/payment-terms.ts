import type { PaymentTermsKind } from '@/core/legal/payment-terms';
import type { Db } from '@/lib/db';
import { currentPaymentTerms } from '@/services/legal/payment-acceptance';

/**
 * La casilla de las condiciones marcada con la versión vigente (Sprint 5.15): lo que envía el navegador al pagar. Se lee de la base (el archivo de textos legales
 * de la preparación de las pruebas), así que sigue valiendo aunque los textos de `docs/legal/` cambien de versión.
 */
export async function acceptedTermsFor(db: Db, kind: PaymentTermsKind, locale: 'es' | 'ca' | 'en' = 'es') {
  const terms = await currentPaymentTerms(db, kind, locale);
  if (!terms) throw new Error(`No hay condiciones publicadas para ${kind}: la preparación de las pruebas debería haberlas archivado.`);
  return { accepted: true as const, version: terms.version, locale: terms.locale };
}
