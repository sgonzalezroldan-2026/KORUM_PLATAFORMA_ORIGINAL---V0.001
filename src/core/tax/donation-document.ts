import { spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { certificateDestination, certificateState, isKeptFamilyDonation, votedProject, type CertificateState, type DestinationInitiative } from './donation-consolidation';

/**
 * Qué documento recibe quien dona (Regla 02 §9). El certificado fiscal exige Ley 49/2002 verificada y el NIF y el nombre del donante; en cualquier otro
 * caso se emite un justificante nominativo, sin efectos fiscales. Las entradas y las recargas nunca dan documento de donación. Devuelve
 * solo los datos.
 *
 * Sprint 5.22a (decisión 28): el certificado de una donación de una familia solo existe cuando su campaña se consigue (`donation-consolidation.ts`); antes,
 * *Mi cuenta* dice que estará disponible entonces y nunca lo cambia por un justificante. El justificante no espera: está desde el pago.
 */

export type DonationDocumentKind = 'TAX_CERTIFICATE' | 'NOMINATIVE_RECEIPT';

export interface DocumentOrganization {
  legalName: string;
  cif: string | null;
  ley49: boolean;
  ley49VerifiedAt: Date | null;
}

export interface DocumentContribution {
  id: number;
  type: string;
  status: string;
  refundedCents: number;
  /** Devolución parcial del cobro: solo la gestión de Mi Hucha (Sprint 5.15) deja la donación con su certificado. */
  partialRefund?: { reason: string; amountCents: number } | null;
  /** Contracargo con la disputa ganada: la donación se mantiene (N36). */
  chargebackCase?: { outcome: string | null } | null;
  /** Devolución entera pedida: un contracargo ganado sobre un cobro ya devuelto no es un donativo (N131 (3)). */
  refundCause: string | null;
  amountCents: number;
  fiscalYear: number;
  createdAt: Date;
  donorFullName: string | null;
  donorTaxIdHmac: string | null;
}

export class DonationDocumentError extends Error {
  constructor(contributionId: number) {
    super(`La aportación ${contributionId} no es una donación que se mantenga (completada y sin reembolso, o con la disputa ganada).`);
    this.name = 'DonationDocumentError';
  }
}

export const isLey49Verified = (organization: Pick<DocumentOrganization, 'ley49' | 'ley49VerifiedAt'>): boolean => organization.ley49 && organization.ley49VerifiedAt !== null;

export function donationDocumentKind(organization: DocumentOrganization, contribution: Pick<DocumentContribution, 'donorTaxIdHmac' | 'donorFullName'>): DonationDocumentKind {
  return isLey49Verified(organization) && contribution.donorTaxIdHmac && contribution.donorFullName ? 'TAX_CERTIFICATE' : 'NOMINATIVE_RECEIPT';
}

/** Situación del documento: el justificante siempre está; el certificado, según su campaña. */
export function donationDocumentState(kind: DonationDocumentKind, initiative: { consolidatedAt: Date | null; status: string }, donatedAt?: Date): CertificateState {
  return kind === 'TAX_CERTIFICATE' ? certificateState(initiative, donatedAt) : 'AVAILABLE';
}

/** La aportación voluntaria a KORUM no aparece: no es un donativo a la entidad. */
export function buildDonationDocument(organization: DocumentOrganization, contribution: DocumentContribution, initiative: DestinationInitiative & { consolidatedAt: Date | null; status: string }) {
  if (!isKeptFamilyDonation(contribution)) throw new DonationDocumentError(contribution.id);
  const kind = donationDocumentKind(organization, contribution);
  return {
    kind,
    state: donationDocumentState(kind, initiative, contribution.createdAt),
    destination: certificateDestination(initiative),
    initiativeTitle: initiative.title,
    votedProject: votedProject(initiative),
    consolidatedAt: initiative.consolidatedAt,
    // Con el año del pago, que no cambia: el ejercicio se reescribe al conseguirse la campaña y un justificante ya impreso debe seguir coincidiendo.
    reference: `DON-${spanishFiscalYear(contribution.createdAt)}-${String(contribution.id).padStart(6, '0')}`,
    organizationLegalName: organization.legalName,
    organizationTaxId: organization.cif,
    donorFullName: contribution.donorFullName,
    amountCents: contribution.amountCents,
    fiscalYear: contribution.fiscalYear,
    donatedAt: contribution.createdAt
  };
}
