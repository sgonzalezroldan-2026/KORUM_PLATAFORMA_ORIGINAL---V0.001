import { normalizeCanonicalEmail } from '@/core/security/email-normalizer';
import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { initiativeIsPublic } from '@/repositories/entity-standing';
import type { Keyring } from '@/core/security/crypto';
import { sealDonorTaxId } from '@/core/tax/tax-id-vault';
import type { Db } from '@/lib/db';
import { canIssueTaxCertificate, newDonationOrder, spanishFiscalYear, type CheckoutFiscal } from './checkout-rules';
import { DONATION_MAX_CENTS, DONATION_MIN_CENTS, GUARANTEE_MAX_CENTS, type CheckoutMethod } from './checkout-limits';

/**
 * Intención de donación (Sprint 3.4): la aportación `PENDING` que confirmará el webhook de Paycomet. Aquí no se mueve dinero ni se escribe en
 * el libro mayor: el asiento lo crea el cobro confirmado (`payment-events.service.ts`). La campaña tiene que estar recaudando y **dentro de su
 * plazo** (`closesAt`): la tarea que la marca como vencida corre una vez al día, así que el cobro no puede fiarse de su estado (Sprint 2.4).
 */

export type DonationIntentBlock = 'NOT_FOUND' | 'NOT_OPEN' | 'INVALID_AMOUNT' | 'FISCAL_NOT_AVAILABLE' | 'GATEWAY_CHANGED';

export class DonationIntentError extends Error {
  readonly reason: DonationIntentBlock;

  constructor(reason: DonationIntentBlock) {
    super(`No se puede iniciar la donación: ${reason}.`);
    this.name = 'DonationIntentError';
    this.reason = reason;
  }
}

export interface DonationIntentInput {
  organizationId: string;
  initiativeId: number;
  amountCents: number;
  guaranteeCents: number;
  buyer: { userId: string; email: string } | { guestEmail: string };
  groupName: string | null;
  /** Ya validado por quien llama (`validateTaxId` lo repite al cifrar). `null` si la persona no pidió el certificado. */
  fiscal: CheckoutFiscal | null;
  method: CheckoutMethod;
  locale: 'es' | 'ca' | 'en';
  /** El pago le dijo que la pasarela de su aportación la paga KORUM (decisión 174). */
  expectedGatewayCovered: boolean;
}

export interface DonationIntent {
  contributionId: number;
  paycometOrder: string;
  totalChargedCents: number;
}

export async function createDonationIntent(db: Db, input: DonationIntentInput, keys: { keyring: Keyring; hmacSecret: string }, now: Date = new Date()): Promise<DonationIntent> {
  const { amountCents, guaranteeCents } = input;
  if (!Number.isSafeInteger(amountCents) || amountCents < DONATION_MIN_CENTS || amountCents > DONATION_MAX_CENTS) throw new DonationIntentError('INVALID_AMOUNT');
  if (!Number.isSafeInteger(guaranteeCents) || guaranteeCents < 0 || guaranteeCents > GUARANTEE_MAX_CENTS) throw new DonationIntentError('INVALID_AMOUNT');

  const initiative = await db.initiative.findFirst({
    where: { id: input.initiativeId, organizationId: input.organizationId },
    select: { format: true, status: true, closesAt: true, raisedCents: true, goalCents: true, absorbsGatewayCostByKorum: true, organization: { select: { ley49: true, ley49VerifiedAt: true, archivedAt: true } } }
  });
  if (!initiative || initiative.organization.archivedAt) throw new DonationIntentError('NOT_FOUND');
  // Una campaña o una entidad suspendidas por un motivo grave no admiten pagos (Sprint 5.10d, decisión 96).
  if (!(await initiativeIsPublic(db, input.initiativeId))) throw new DonationIntentError('NOT_FOUND');
  // Solo las campañas de presupuesto reciben donaciones: la taquilla vende entradas (`reserveTickets`).
  if (initiative.format !== 'BUDGET' || initiative.status !== 'FUNDRAISING' || !paymentsOpen(initiative.closesAt, now)) throw new DonationIntentError('NOT_OPEN');

  // «KORUM cubre la pasarela» (decisión 174): si el pago lo prometió y KORUM la dejó de cubrir mientras se elegía, no se cobra sin decirlo. Si está cubierta, el
  // pago guarda la promesa y el cobro la respeta aunque KORUM la deje de cubrir mientras el banco lo confirma (`payment-events.service.ts`). Solo se mira con la
  // meta superada, como la oferta (`offerGatewayCovered`): por debajo de ella nadie sabe si KORUM la cubre, y responder distinto lo diría.
  const surpassed = initiative.goalCents > 0 && initiative.raisedCents >= initiative.goalCents;
  if (input.expectedGatewayCovered && surpassed && !initiative.absorbsGatewayCostByKorum) throw new DonationIntentError('GATEWAY_CHANGED');

  const certificate = canIssueTaxCertificate(initiative.organization);
  if (input.fiscal && !certificate) throw new DonationIntentError('FISCAL_NOT_AVAILABLE');
  // El NIF solo se guarda cifrado (con su HMAC para el Modelo 182), nunca en claro; el nombre va en el orden de la declaración.
  const fiscal = input.fiscal
    ? { ...sealDonorTaxId(input.fiscal.taxId, keys), donorFullName: input.fiscal.fullName.toUpperCase(), donorProvinceCode: input.fiscal.provinceCode, isTaxDeductible: true }
    : {};

  const buyer = 'userId' in input.buyer
    ? { userId: input.buyer.userId, canonicalEmail: normalizeCanonicalEmail(input.buyer.email) }
    : { guestEmail: input.buyer.guestEmail, canonicalEmail: normalizeCanonicalEmail(input.buyer.guestEmail) };
  const paycometOrder = newDonationOrder();
  const totalChargedCents = amountCents + guaranteeCents;
  const contribution = await db.contribution.create({
    data: {
      organizationId: input.organizationId,
      initiativeId: input.initiativeId,
      ...buyer,
      ...fiscal,
      locale: input.locale,
      fiscalYear: spanishFiscalYear(now),
      type: 'DONATION',
      groupName: input.groupName,
      amountCents,
      guaranteeContributionCents: guaranteeCents,
      totalChargedCents,
      paymentMethod: input.method,
      paycometOrder,
      status: 'PENDING',
      gatewayCoverPromised: initiative.absorbsGatewayCostByKorum,
      createdAt: now
    },
    select: { id: true }
  });
  return { contributionId: contribution.id, paycometOrder, totalChargedCents };
}
