import type { DoubleCheckMethod, DoubleCheckTargetType, MemberRole, PayoutDestination } from '@/generated/prisma/enums';
import { dataHmac, safeEqual } from './data-hmac';

/**
 * Huella de la doble firma. `targetDigest` resume lo que se firma (importe y cuenta destino de una liquidación, texto de una idea) y entra
 * en `signatureHash`: si después cambia cualquiera de esos datos, o alguien edita la fila de la firma, la firma deja de valer. También entra
 * la fila del cargo (`membershipId`): quien pierde el rol no recupera su firma aunque se lo vuelvan a dar.
 */

const toText = (parts: ReadonlyArray<string | number | null>) => JSON.stringify(parts);

/** Lo que se firma de una liquidación de campaña (Sprint 4.4a): sin el IBAN ni el CIF en claro, que van cifrados; su HMAC y el contenido de la factura. */
export interface PayoutDigestInput {
  organizationId: string;
  netPaidCents: number;
  korumFeeSettledCents: number;
  destinationType: PayoutDestination;
  beneficiaryName: string;
  /** HMAC del IBAN y el CIF del proveedor (`beneficiaryDigest`); nulo si el destino es la entidad. */
  beneficiaryDigest: string | null;
  providerInvoiceFileId: string | null;
  /** Huella SHA-256 del contenido de la factura adjunta: cambiar el fichero (aunque conserve su id) invalida las firmas (heredado del Sprint 2.2). */
  providerInvoiceSha256: string | null;
  /**
   * Cuándo confirmó quien la pidió el destino del dinero (Sprint 5.19, decisión 149). Entra en lo firmado: cada petición lleva su confirmación, así que pedirla
   * de nuevo, aunque no cambie nada más, deja sin valor las firmas anteriores (auditoría financiera del 5.19, R1). `null` en las liquidaciones anteriores a
   * la casilla, cuya huella no cambia: las ya hechas se siguen verificando igual.
   */
  purposeConfirmedAt: Date | null;
  /**
   * Lo que la liquidación descuenta de las deudas de la entidad con KORUM (Sprint 5.20c, decisión 191). Entra en lo firmado solo si descuenta algo: la huella de
   * las liquidaciones sin deuda (todas las anteriores) no cambia.
   */
  debtCollectedCents: number;
}

export function payoutTargetDigest(secret: string, payout: PayoutDigestInput, destinationAccount: string | null): string {
  return dataHmac(
    secret,
    'double-check-target-payout-v2',
    toText([
      payout.organizationId,
      payout.netPaidCents,
      payout.korumFeeSettledCents,
      payout.destinationType,
      destinationAccount,
      payout.beneficiaryName,
      payout.beneficiaryDigest,
      payout.providerInvoiceFileId,
      payout.providerInvoiceSha256,
      ...(payout.purposeConfirmedAt ? [payout.purposeConfirmedAt.toISOString()] : []),
      ...(payout.debtCollectedCents > 0 ? ['debt', payout.debtCollectedCents] : [])
    ])
  );
}

/**
 * Huella de una liquidación tal como está guardada. La cuenta destino que se firma es la de la entidad en Paycomet si el dinero va a ella; si va a un
 * proveedor, su cuenta la fija el IBAN (ya dentro de `beneficiaryDigest`) y un cambio de la cuenta de la entidad no invalida esas firmas.
 */
export function payoutDigestFor(
  secret: string,
  payout: Omit<PayoutDigestInput, 'providerInvoiceSha256'> & { providerInvoiceFile: { sha256: string } | null },
  organizationSplitId: string | null
): string {
  const { providerInvoiceFile, ...rest } = payout;
  return payoutTargetDigest(secret, { ...rest, providerInvoiceSha256: providerInvoiceFile?.sha256 ?? null }, payout.destinationType === 'PROVIDER' ? null : organizationSplitId);
}

/**
 * Liquidación del Fondo de actividades (Sprint 4.2f): importe, destino escrito por la entidad (el justificante de uso), cuenta destino y de qué comercio
 * es cada parte. Si cambia cualquiera de esos datos, las firmas dejan de valer. Una entrega automática (Sprint 5.19a2) no lleva destino escrito ni se firma: su
 * huella se calcula con el destino vacío solo para que quien bloquea la fila no tenga que distinguirla.
 */
export function activityFundTargetDigest(
  secret: string,
  payout: { id: number; organizationId: string; amountCents: number; debtCollectedCents: number; purpose: string | null; splits: ReadonlyArray<{ sponsorId: number; amountCents: number }> },
  destinationAccount: string | null
): string {
  const parts = [...payout.splits].sort((a, b) => a.sponsorId - b.sponsorId).flatMap((split) => [split.sponsorId, split.amountCents]);
  // Lo que se descuenta para las deudas de la entidad (Sprint 5.20c2b) también se firma; sin deuda, la huella es la de siempre y las firmas anteriores valen.
  const debt = payout.debtCollectedCents > 0 ? ['debt', payout.debtCollectedCents] : [];
  return dataHmac(secret, 'double-check-target-activity-fund-v1', toText([payout.organizationId, payout.id, payout.amountCents, payout.purpose ?? '', destinationAccount, ...parts, ...debt]));
}

export function ideaTargetDigest(secret: string, idea: { organizationId: string; title: string; category: string; description: string }): string {
  return dataHmac(secret, 'double-check-target-idea-v1', toText([idea.organizationId, idea.title, idea.category, idea.description]));
}

export interface SignatureHashInput {
  organizationId: string;
  targetType: DoubleCheckTargetType;
  targetId: number;
  targetDigest: string;
  signerUserId: string;
  signerRole: MemberRole;
  membershipId: number;
  signedAt: Date;
  otpVerifiedAt: Date | null;
  /** Cómo se comprobó (Sprint 5.25f). Solo entra en la huella la firma del panel: las del email conservan la huella de siempre. */
  method?: DoubleCheckMethod;
}

export function computeSignatureHash(secret: string, input: SignatureHashInput): string {
  return dataHmac(
    secret,
    'double-check-signature-v1',
    toText([input.organizationId, input.targetType, input.targetId, input.targetDigest, input.signerUserId, input.signerRole, input.membershipId, input.signedAt.toISOString(), input.otpVerifiedAt?.toISOString() ?? null, ...(input.method === 'PANEL_APP_CODE' ? ['PANEL_APP_CODE'] : [])])
  );
}

export function verifySignatureHash(secret: string, input: SignatureHashInput, signatureHash: string): boolean {
  return safeEqual(computeSignatureHash(secret, input), signatureHash);
}
