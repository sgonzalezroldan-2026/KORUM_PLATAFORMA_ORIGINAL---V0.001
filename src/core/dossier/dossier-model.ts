import type { ChargebackOutcomeKey } from '@/core/finance/chargeback-review-rules';
/**
 * Expediente exportable (Sprint 5.8b, trazabilidad): lo que se sabe de una aportación, de una campaña o de una liquidación, reunido en un PDF para una
 * reclamación, un contracargo o una inspección. Aquí solo está la forma de los datos (lo que viaja en la dirección web, en `dossier-request.ts`); los carga
 * `src/services/dossier/` y los maqueta `dossier-pdf.ts`. Funciones puras, sin base de datos.
 *
 * **Criterio de datos personales (el más prudente, mientras el abogado no responda; CUMPLIMIENTO §9):** el expediente no lleva nunca el email, el NIF, el
 * nombre de quien aporta, su IP, su dispositivo, su tarjeta ni el identificador de su cuenta. Una persona que aporta es «una cuenta registrada» o «una
 * persona invitada». Se nombra, con su cargo, a quien firma por la entidad (ya figura así en el justificante del Fondo de actividades); en el expediente
 * que descarga la entidad, solo a quien firma **hoy**. También salen el titular que recibe una liquidación (la entidad o su proveedor) y, en la consola,
 * el comercio que paga un patrocinio. El de una aportación solo existe en la consola: para la entidad las aportaciones son anónimas (Regla 02 §7), y por
 * eso en el suyo los movimientos de la hucha van **sumados por tipo para toda la campaña**, nunca cobro a cobro ni por días.
 */

export const DOSSIER_KINDS = ['contribution', 'initiative', 'payout'] as const;
export type DossierKind = (typeof DOSSIER_KINDS)[number];
export type DossierScope = 'console' | 'entity';

/** Lo que una entidad puede descargar de sí misma. */
export const ENTITY_DOSSIER_KINDS: readonly DossierKind[] = ['initiative', 'payout'];

export const isDossierKind = (value: unknown): value is DossierKind => typeof value === 'string' && (DOSSIER_KINDS as readonly string[]).includes(value);

/** Tope de filas de cada lista del PDF: los totales se calculan siempre sobre todo; la lista enseña lo más reciente. */
export const DOSSIER_LEDGER_LIMIT = 1_500;
export const DOSSIER_AUDIT_LIMIT = 300;
export const DOSSIER_LIST_LIMIT = 500;
/** Apuntes que se leen como mucho para agrupar los movimientos de la entidad (se agrupan todos los leídos; si hubiera más, el PDF lo dice). */
export const DOSSIER_MOVEMENT_LIMIT = 50_000;

export interface DossierJournal {
  id: number;
  kind: string;
  occurredAt: Date;
  /** Pedido de Paycomet del asiento, si lo lleva. Solo en la consola. */
  reference: string | null;
  reversesId: number | null;
  entries: Array<{ account: string; direction: 'DEBIT' | 'CREDIT'; amountCents: number }>;
}

/**
 * Movimientos en lo que es de la entidad (la hucha de su campaña o lo aprobado para enviarle), sumados por tipo. Así el expediente de la entidad cuadra al
 * céntimo sin enseñar la hora ni el importe de cada aportación, que permitirían saber de quién es: lo que sale de aportaciones de personas va en una sola
 * fila para toda la campaña (`groupEntityMovements`); lo demás (la aprobación de la liquidación, el dinero de un comercio), por su día.
 */
export interface DossierMovement {
  /**
   * Primer y último día de España (`AAAA-MM-DD`) de la fila; iguales si es un solo día. `null` en lo que añade la bolsa Matching 2x: sus días, cruzados con
   * los de una fila de dos movimientos en dos días distintos, dirían qué importe tuvo la aportación de cada día.
   */
  from: string | null;
  to: string | null;
  kind: string;
  account: string;
  direction: 'DEBIT' | 'CREDIT';
  /** Cuántos son. `null` en lo que añade la bolsa Matching 2x: su número, restado del de donaciones, diría cuántas quedaron sin emparejar (y si es una, cuál). */
  count: number | null;
  totalCents: number;
}

export interface DossierLedger {
  /** Solo en la consola: los asientos enteros. */
  journals: DossierJournal[];
  /** Solo en el expediente de la entidad: sus movimientos, sumados por tipo. */
  movements: DossierMovement[];
  /** Solo en el expediente de la entidad: hay tantos apuntes que no se suman aquí (una suma parcial, restada de las tablas, dejaría lo que falta). */
  movementsOmitted: boolean;
  /** Asientos (o, para la entidad, apuntes) que existen en total; si son más que los leídos, el PDF lo dice. */
  totalJournals: number;
  /** Asientos de la lista cuyo debe no es igual a su haber. Siempre debe ser 0. */
  unbalanced: number;
}

/** Una cifra de la ficha frente a la misma cifra reconstruida desde los apuntes del libro mayor. */
export interface DossierCheck {
  key: 'raised' | 'charged' | 'refunded' | 'payoutNet' | 'payoutSent' | 'entityChargeDeducted' | 'debtCollected';
  recordCents: number;
  ledgerCents: number;
}

export interface DossierSignature {
  target: 'IDEA_APPROVAL' | 'ESCROW_PAYOUT';
  role: string;
  /** `null`: una cuenta suprimida o, en el expediente de la entidad, alguien que ya no firma por ella. */
  name: string | null;
  signedAt: Date;
  otpVerified: boolean;
  /** Huella de la firma (HMAC de lo firmado): si lo firmado cambia, deja de valer. */
  hash: string;
}

export interface DossierEmailGroup {
  templateKey: string;
  status: string;
  count: number;
  firstAt: Date;
  lastAt: Date;
}

export type DossierActor =
  | { kind: 'system' | 'webhook' | 'gate' | 'anonymous' | 'korum' | 'formerMember' | 'other' | 'erased' }
  | { kind: 'member'; name: string; role: string; roleLabel: string | null };

export interface DossierAuditRow {
  occurredAt: Date;
  action: string;
  actor: DossierActor;
  target: { type: string; id: string | null; name: string | null };
  statusChange: { from: string; to: string; reason: string | null } | null;
}

export interface DossierPayoutView {
  id: number;
  destinationType: string;
  beneficiaryName: string;
  /** Código del banco y cuatro últimos dígitos del IBAN del proveedor; nunca la cuenta entera. */
  iban: { bank: string | null; last4: string } | null;
  /** Lleva un justificante adjunto (factura, proforma, albarán…): es opcional desde el Sprint 5.19. */
  hasProviderInvoice: boolean;
  /** Cuándo confirmó quien la pidió que el dinero se destina a lo que describe la campaña (Sprint 5.19, decisión 149); `null` en las anteriores. */
  purposeConfirmedAt: Date | null;
  /** Entrega automática (Sprint 5.19a2, decisión 148): cuándo la aprobó la plataforma, sin firmas ni confirmación del destino. `null` en las firmadas. */
  autoDeliveredAt: Date | null;
  /**
   * Venta cerrada por la plataforma (Sprint 5.20b2, decisión 184): el cargo por las devoluciones que provocó la entidad se llevó todo lo que quedaba; no la
   * pidió ni la firmó nadie y no salió dinero hacia la entidad. `null` en las demás.
   */
  closedByChargeAt: Date | null;
  /**
   * Cerrada por la plataforma (Sprint 5.20c, decisión 191): lo que la entidad debía a KORUM se llevó todo lo que quedaba; no la pidió ni la firmó nadie y no salió
   * dinero hacia la entidad. `null` en las demás.
   */
  closedByDebtAt: Date | null;
  /**
   * Lo que se descontó del cargo por las devoluciones de esta venta al aprobarla: el haber de `ORG_CHARGES_RECEIVABLE` en su asiento menos lo que ese mismo haber
   * cobró de deudas anteriores por cargos (Sprint 5.20c); 0 si no hay cargo o aún no se ha aprobado.
   */
  entityChargeDeductedCents: number;
  /**
   * Lo que la liquidación descuenta de las deudas de la entidad con KORUM (Sprint 5.20c), como lo guarda la liquidación desde que se pide: solo se ha descontado
   * de verdad si está aprobada (`escrowOutCents !== null`); una que espera firmas o una anulada aún no ha descontado nada.
   */
  debtCollectedCents: number;
  netPaidCents: number;
  /** Lo que retuvo KORUM: su comisión ya rebajada en la bonificación del Auto-Impulso. */
  korumFeeSettledCents: number;
  /**
   * Bonificación comercial de KORUM sobre su comisión (Auto-Impulso, Sprint 5.21, decisiones 81 y 237); 0 si no hay. Solo en una liquidación aprobada, donde la
   * base ya no deja cambiarla: la de una que espera firmas o una anulada puede no corresponder a sus cifras.
   */
  selfBoostCents: number;
  status: string;
  createdAt: Date;
  approvedAt: Date | null;
  executedAt: Date | null;
  /** Solo en una liquidación anulada (Sprint 5.20c3c, N83): cuándo la anuló la base y por qué se devolvió o se canceló su campaña. */
  cancelledAt: Date | null;
  cancelReason: 'CAMPAIGN_REFUNDED' | 'CAMPAIGN_CANCELLED' | null;
  /**
   * Lo que salió de la hucha al aprobarse (debe de `INITIATIVE_ESCROW` en su asiento de aprobación): el importe para el proyecto, la comisión de KORUM, el
   * cargo por las devoluciones descontado y el coste de la pasarela incluido en la meta. `null` si aún no se ha aprobado.
   */
  escrowOutCents: number | null;
  /** Solo en la consola: los envíos cobro a cobro (los más recientes si hay muchos). */
  splits: Array<{ contributionId: number; chargedAt: Date; amountCents: number; status: string; executedAt: Date | null }>;
  /** Los envíos por estado: cuántos y cuánto suman. */
  splitSummary: Array<{ status: string; count: number; totalCents: number }>;
  /** Envíos que existen en total (la lista puede ser más corta). */
  totalSplits: number;
}

export interface DossierInitiativeView {
  id: number;
  title: string;
  walletEscrowId: string;
  format: string;
  status: string;
  createdAt: Date;
  closesAt: Date;
  firstPayinAt: Date | null;
  closedAt: Date | null;
  goalCents: number;
  raisedCents: number;
  totalContributions: number;
  /** Las 4 líneas públicas (Regla 02 §1), solo en campañas de presupuesto. `'mismatch'`: las cifras guardadas no cuadran con la meta, y el PDF lo dice. */
  breakdown: { line1Cents: number; line2Cents: number; line3Cents: number; line4Cents: number } | 'mismatch' | null;
  /**
   * Aportaciones por tipo y estado. En el expediente de la entidad el Auto-Impulso cuenta como una aportación más (Regla 02 §7). Dos estados no son de la
   * base: `MOVED`, el de un patrocinio cobrado en esta campaña cuyo dinero pasó a la bolsa del comercio (lo que de ella se coloca aquí va en `sponsorAllocations`); y
   * `POOL`, el de un patrocinio que es una bolsa Matching 2x (su dinero entra en la hucha al emparejar donaciones y ya figura en la línea de la bolsa), y
   * `POOL_PARTLY_MOVED` si además parte de esa bolsa ya se llevó a la bolsa del comercio o a otra campaña.
   * Y dos más: `CHARGEBACK_AFTER_PAYOUT` y `REFUNDED_AFTER_PAYOUT`, los de una aportación contracargada o devuelta con la campaña ya liquidada (su dinero
   * ya se había enviado, lo asumió KORUM y sigue en lo recaudado). Lo que añade la bolsa Matching 2x no está aquí. Las líneas cobradas y esas dos +
   * `matchingAddedCents` + `sponsorAllocations` suman lo recaudado, en los dos expedientes.
   */
  contributions: Array<{ type: string; status: string; count: number; totalCents: number }>;
  /**
   * Lo que la bolsa Matching 2x ha añadido a la hucha y sigue contando en lo recaudado, según el libro mayor (no según el estado de cada liberación: una
   * bolsa devuelta o contracargada con la campaña ya liquidada deja sus liberaciones como devueltas, pero ese dinero ya se envió y lo recaudado no baja).
   */
  matchingAddedCents: number;
  /** Solo en la consola, como detalle que no suma: las liberaciones de la bolsa por su estado, con su número. Para la entidad va vacío (sin número). */
  matchingDetail: Array<{ status: string; count: number; totalCents: number }>;
  /**
   * Dinero de patrocinios colocado en esta campaña desde la bolsa del comercio (asignaciones vigentes): de cuántos comercios y cuánto. También el de un
   * cobro de esta misma campaña que volvió a ella (una renovación colocada en su campaña de referencia), y el de una asignación cerrada con la campaña ya
   * liquidada (el cobro del comercio se deshizo después: ese dinero ya se había enviado).
   */
  sponsorAllocations: { count: number; totalCents: number };
}

export interface DossierContributionView {
  id: number;
  type: string;
  status: string;
  method: string;
  createdAt: Date;
  fiscalYear: number;
  /** Quién paga, sin identificarla: una cuenta (o una ya suprimida), una persona invitada, un comercio (con su nombre) o KORUM (Auto-Impulso). */
  payer: { kind: 'account' | 'erasedAccount' | 'guest' | 'korum' | 'matching' } | { kind: 'sponsor'; name: string };
  wantsTaxCertificate: boolean;
  ticketQuantity: number | null;
  amountCents: number;
  guaranteeCents: number;
  matchedBonusCents: number;
  totalChargedCents: number;
  refundedCents: number;
  refundedAt: Date | null;
  order: string | null;
  authCode: string | null;
  /** Avisos firmados de Paycomet sobre ese pedido: solo los campos que firma Paycomet, nunca la tarjeta. */
  notifications: Array<{ receivedAt: Date; transactionType: string; response: string; amountCents: number | null; status: string }>;
  /** Liquidaciones que repartieron este cobro. */
  splits: Array<{ source: 'campaign' | 'fund'; payoutId: number; amountCents: number; status: string; executedAt: Date | null }>;
  /** Lecturas de su QR en la puerta o en el puesto de canje (Sprint 5.19b, decisión 72): la prueba de que se usó. Sin quién lo leyó. */
  checkIns: Array<{ at: Date; quantity: number; accepted: boolean; offline: boolean }>;
  /** Su caso de contracargo, si el banco lo retiró con el dinero ya fuera de la hucha (Sprint 5.19b, decisión 53). */
  chargebackCase: { reference: string; status: 'OPEN' | 'RESOLVED'; outcome: ChargebackOutcomeKey | null; amountCents: number; claimableCents: number; openedAt: Date; resolvedAt: Date | null } | null;
}

/**
 * Condiciones económicas y textos públicos de la campaña (Sprint 5.18, decisión 87 y `L-096`). `accepted`: las que aceptó quien firma y con las que se publicó (sin
 * su nombre: quién fue lo dice el registro de actividad, con el criterio de siempre); `null` si se publicó antes del 5.18 o aún no se ha publicado.
 * `textVersions`: lo que decía la ficha antes de cada cambio con la campaña recaudando, del más antiguo al más reciente (los más recientes si hay muchos).
 */
export interface DossierTerms {
  accepted: {
    acceptedAt: Date;
    publishedAt: Date;
    purpose: 'PUBLISH' | 'REVIEW';
    kind: 'BUDGET' | 'EVENT' | 'VOUCHER';
    bracketBps: number | null;
    digitalFeeUnitCents: number | null;
    units: number | null;
    /** Vales: con tope (`true`) o con objetivo orientativo (`false`). */
    capped: boolean | null;
    goalCents: number;
    exemptUsedCents: number;
    commissionCents: number;
    maintFeeCents: number;
    gatewayCents: number;
    totalRetainedCents: number;
    /** Quien publicó se comprometió a destinar lo recaudado solo a lo que describe (Sprint 5.19, decisión 150); `false` en lo publicado antes. */
    purposeCommitment: boolean;
  } | null;
  textVersions: Array<{ validFrom: Date | null; replacedAt: Date; description: string; rewardText: string | null; rewardEnabled: boolean; showPublicBreakdown: boolean }>;
  /** Cambios que existen en total (la lista puede ser más corta). */
  totalTextVersions: number;
}

/** Textos anteriores que caben en el PDF: los más recientes. */
export const DOSSIER_TEXT_VERSION_LIMIT = 30;

/** El cargo a la entidad por las devoluciones que provocó en la venta (Sprint 5.20b2), con sus importes guardados: lo descontado al liquidar y la deuda. */
export interface DossierEntityCharge {
  id: number;
  refunds: number;
  totalCents: number;
  deductedCents: number;
  debtCents: number;
  /** Lo que queda hoy de esa deuda (Sprint 5.20c: lo descontado de liquidaciones posteriores, lo rebajado y lo dejado de reclamar ya no cuentan); `null` sin deuda. */
  debtOutstandingCents: number | null;
  createdAt: Date;
}

interface DossierCommon {
  scope: DossierScope;
  /** Referencia del expediente: `EXP-A-…` (aportación), `EXP-C-…` (campaña) o `EXP-L-…` (liquidación). */
  reference: string;
  generatedAt: Date;
  entity: { name: string; legalName: string };
  initiative: DossierInitiativeView;
  terms: DossierTerms;
  /** Solo en el expediente de una campaña o de una liquidación; `null` si la venta no tiene cargo. */
  entityCharge: DossierEntityCharge | null;
  ledger: DossierLedger;
  checks: DossierCheck[];
  signatures: DossierSignature[];
  emails: DossierEmailGroup[];
  audit: DossierAuditRow[];
  /** Hay más registros de actividad que los de la lista. */
  auditTruncated: boolean;
}

export type DossierData =
  | (DossierCommon & { kind: 'contribution'; contribution: DossierContributionView; payout: null })
  | (DossierCommon & { kind: 'initiative'; payout: DossierPayoutView | null })
  | (DossierCommon & { kind: 'payout'; payout: DossierPayoutView });

const PREFIX: Record<DossierKind, string> = { contribution: 'EXP-A', initiative: 'EXP-C', payout: 'EXP-L' };
export const dossierReference = (kind: DossierKind, id: number): string => `${PREFIX[kind]}-${id}`;
