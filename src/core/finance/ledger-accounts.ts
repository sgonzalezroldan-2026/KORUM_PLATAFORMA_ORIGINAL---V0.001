import type { LedgerAccount, LedgerDirection, LedgerJournalKind } from '@/generated/prisma/enums';

/**
 * Plan de cuentas de KORUM (Regla 02 §3 y skill korum-escrow-payments §2).
 * - `nature`: lado en el que crece la cuenta. Activo y gasto crecen al DEBE; pasivo e ingreso, al HABER. El saldo que se
 *   muestra es siempre positivo cuando la cuenta «tiene» dinero en su sentido natural.
 * - `requires`: dimensiones de subcuenta obligatorias en cada apunte, para poder calcular saldos por iniciativa, entidad,
 *   familia o comercio sin ambigüedad.
 */
export type AccountNature = 'ASSET' | 'LIABILITY' | 'REVENUE' | 'EXPENSE';
export type LedgerDimension = 'organizationId' | 'initiativeId' | 'userId' | 'sponsorId';

interface AccountRule {
  nature: AccountNature;
  requires: readonly LedgerDimension[];
}

export const ACCOUNT_RULES: Record<LedgerAccount, AccountRule> = {
  PSP_CLEARING: { nature: 'ASSET', requires: [] },
  INITIATIVE_ESCROW: { nature: 'LIABILITY', requires: ['organizationId', 'initiativeId'] },
  FAMILY_WALLET: { nature: 'LIABILITY', requires: ['userId'] },
  SPONSOR_CREDIT_POOL: { nature: 'LIABILITY', requires: ['organizationId', 'sponsorId'] },
  MATCHING_POOL: { nature: 'LIABILITY', requires: ['initiativeId', 'sponsorId'] },
  ORG_PAYABLE: { nature: 'LIABILITY', requires: ['organizationId'] },
  REFUNDS_PAYABLE: { nature: 'LIABILITY', requires: [] },
  TAX_PAYABLE_VAT: { nature: 'LIABILITY', requires: [] },
  KORUM_REVENUE_GUARANTEE: { nature: 'REVENUE', requires: [] },
  KORUM_REVENUE_BRACKET: { nature: 'REVENUE', requires: [] },
  KORUM_REVENUE_SPONSOR_FEE: { nature: 'REVENUE', requires: [] },
  KORUM_REVENUE_TICKET_FEE: { nature: 'REVENUE', requires: [] },
  KORUM_REVENUE_MAINTENANCE: { nature: 'REVENUE', requires: [] },
  KORUM_REVENUE_TOPUP_FEE: { nature: 'REVENUE', requires: [] },
  GATEWAY_FEES_RECOVERED: { nature: 'REVENUE', requires: [] },
  GATEWAY_FEES_EXPENSE: { nature: 'EXPENSE', requires: [] },
  AUTO_BOOST_EXPENSE: { nature: 'EXPENSE', requires: [] },
  CHARGEBACK_LOSSES: { nature: 'EXPENSE', requires: [] },
  // Fondo de actividades de la entidad (Sprint 4.2f): por comercio, porque cada parte se liquida desde el cobro original de su comercio.
  ORG_ACTIVITY_FUND: { nature: 'LIABILITY', requires: ['organizationId', 'sponsorId'] },
  // IVA de la entidad que paga un comercio en modo publicidad (Sprint 5.16a): espera aquí hasta que la entidad lo admite y pasa a su Fondo de actividades.
  SPONSOR_ENTITY_VAT: { nature: 'LIABILITY', requires: ['organizationId', 'sponsorId'] },
  // Contracargo de algo ya liquidado (Sprint 5.19b, decisión 53): lo que el banco retiró mientras se revisa, y lo que al cerrarlo se reclama a la entidad.
  CHARGEBACKS_IN_REVIEW: { nature: 'ASSET', requires: ['organizationId'] },
  ORG_CLAIMS_RECEIVABLE: { nature: 'ASSET', requires: ['organizationId'] },
  CHARGEBACK_FEES_EXPENSE: { nature: 'EXPENSE', requires: [] },
  // Lo que PAYCOMET cobra por cada devolución (Sprint 5.20a3, decisión 175): coste de KORUM, como la tasa por contracargo.
  REFUND_FEES_EXPENSE: { nature: 'EXPENSE', requires: [] },
  // Lo que la entidad paga a KORUM por las devoluciones que provoca (Sprint 5.20b2, decisiones 63, 69, 70 y 179): lo que su venta no cubrió queda como deuda,
  // por entidad, y el coste de devolver que recupera KORUM. La gestión y la pasarela vuelven a sus cuentas de siempre.
  ORG_CHARGES_RECEIVABLE: { nature: 'ASSET', requires: ['organizationId'] },
  // La tasa de PAYCOMET de un contracargo perdido que asume la entidad, sin su IVA (Sprint 5.20c3d, decisión 225).
  CHARGEBACK_FEES_RECOVERED: { nature: 'REVENUE', requires: [] },
  REFUND_FEES_RECOVERED: { nature: 'REVENUE', requires: [] },
  ORG_DEBT_WRITE_OFFS: { nature: 'EXPENSE', requires: ['organizationId'] },
  // Lo que la entidad debe por un incumplimiento de las condiciones que pone el Super-Admin (Sprint 5.20c3, decisión 196), aparte de los cargos y de lo reclamado
  // tras un contracargo, y la penalización por incumplimiento (sin IVA: indemnización, art. 78.Tres.1.º de la Ley del IVA). La comisión que correspondía va a
  // `KORUM_REVENUE_BRACKET` con su cuota.
  ORG_BREACH_RECEIVABLE: { nature: 'ASSET', requires: ['organizationId'] },
  KORUM_REVENUE_PENALTY: { nature: 'REVENUE', requires: [] },
  // Lo que KORUM devuelve por transferencia a una entidad tras revisar a su favor un contracargo que se le reclamó (Sprint 5.20c3c, N35): lo que ya había pagado
  // de esa reclamación, hasta que la transferencia se marca hecha.
  ORG_REVIEW_RETURNS_PAYABLE: { nature: 'LIABILITY', requires: ['organizationId'] },
  // Lo que una entidad paga a KORUM desde su panel sin deberlo (Sprint 5.20c4): su aportación voluntaria, sin IVA (decisión 232), y la base de un servicio que el
  // Super-Admin le pide, con su cuota en `TAX_PAYABLE_VAT` (decisión 233). Por entidad, para verlo en su ficha.
  KORUM_REVENUE_ENTITY_SUPPORT: { nature: 'REVENUE', requires: ['organizationId'] },
  KORUM_REVENUE_SERVICES: { nature: 'REVENUE', requires: ['organizationId'] }
};

/** Cuentas que crecen al DEBE. */
export function isDebitNormal(account: LedgerAccount): boolean {
  const { nature } = ACCOUNT_RULES[account];
  return nature === 'ASSET' || nature === 'EXPENSE';
}

/** Saldo en el sentido natural de la cuenta a partir de las sumas del debe y del haber. */
export function naturalBalance(account: LedgerAccount, debitCents: number, creditCents: number): number {
  return isDebitNormal(account) ? debitCents - creditCents : creditCents - debitCents;
}

export interface JournalLine {
  account: LedgerAccount;
  direction: LedgerDirection;
  /** Céntimos, entero estrictamente positivo: el signo lo da `direction`. */
  amountCents: number;
  organizationId?: string | null;
  initiativeId?: number | null;
  userId?: string | null;
  sponsorId?: number | null;
}

export interface PostJournalInput {
  /** Identifica la operación de origen (p. ej. `paycomet:payin:ORD-123`). Repetirla devuelve el asiento existente. */
  idempotencyKey: string;
  kind: LedgerJournalKind;
  description: string;
  lines: JournalLine[];
  organizationId?: string | null;
  initiativeId?: number | null;
  contributionId?: number | null;
  walletTxId?: number | null;
  payoutId?: number | null;
  paycometReference?: string | null;
  occurredAt?: Date;
  /** `userId` de quien lo provoca, o `system` / `webhook`. */
  createdById?: string | null;
}

export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
