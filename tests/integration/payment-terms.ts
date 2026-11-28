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

/**
 * Lo que envía la página de renovación desde el Sprint 5.16c: el nivel que propone (el de su categoría actual) y los datos del año anterior sin tocar. Así la prueba
 * renueva igual que lo haría un comercio que no cambia nada.
 */
export async function renewalChoiceFor(db: Db, sponsorId: number) {
  const sponsor = await db.sponsor.findUniqueOrThrow({
    where: { id: sponsorId },
    select: { name: true, contactPerson: true, phone: true, email: true, address: true, website: true, billingName: true, billingAddress: true, amountCents: true, organization: { select: { sponsorTiersCents: true } } }
  });
  const tierCents = sponsor.organization.sponsorTiersCents.includes(sponsor.amountCents) ? sponsor.amountCents : (sponsor.organization.sponsorTiersCents[0] ?? sponsor.amountCents);
  return {
    tierCents,
    details: { businessName: sponsor.name, taxId: '', contactPerson: sponsor.contactPerson, phone: sponsor.phone, email: sponsor.email, address: sponsor.address || 'Calle Mayor 1, 28001 Madrid', website: sponsor.website, billingName: sponsor.billingName, billingAddress: sponsor.billingAddress }
  };
}
