import { getAccountBalance } from '@/core/finance/ledger-balances';
import type { Db } from '@/lib/db';

/**
 * Lo que la consola de contracargos lee del dinero (Sprint 5.19b, auditoría financiera del sprint): si lo que se podría reclamar a la entidad ya le llegó y
 * cuánto hay en revisión y reclamado, siempre desde el libro mayor y las liquidaciones, nunca desde lo que dice el caso.
 *
 * **¿Ya le llegó?** Una liquidación aprobada, enviándose o fallida aún no ha mandado ese dinero: reclamarlo sería cobrar a la entidad algo que quizá nunca reciba
 * (un reparto fallido que no se puede replanificar). Por eso solo se reclama cuando el dinero salió de verdad:
 * - el de una campaña, cuando su liquidación está **hecha** (`EXECUTED`); también la que cerró la plataforma porque el cargo por las devoluciones (Sprint 5.20b2) o
 *   lo que la entidad debía a KORUM (Sprint 5.20c) se lo llevó todo: ese dinero pagó lo que la entidad debía, así que le llegó;
 * - el de un comercio que llegó a la entidad por otras campañas o por el Fondo de actividades (`fromEscrow`), cuando la entidad no tiene ninguna liquidación de
 *   campaña ni del Fondo a medio enviar;
 * - el de un comercio de esa campaña, cuando además no hay ninguna liquidación del Fondo a medio enviar: su IVA de la entidad pudo pasar al Fondo y salir por ahí
 *   (auditoría financiera del sprint, segunda vuelta).
 */

/** Los mismos estados que `SETTLING_PAYOUT_STATUSES` (`services/entity/suspended-funds.ts`), aquí para no cargar el motor de la suspensión en el camino del webhook. */
const SENDING = ['APPROVED', 'PROCESSING', 'FAILED'] as const;

export interface CaseOrigin {
  initiativeId: number;
  organizationId: string;
  fromEscrow: boolean;
  /** El cobro era de un comercio: su IVA de la entidad pudo pasar al Fondo de actividades, que se liquida aparte. */
  sponsored: boolean;
}

/** De dónde viene el dinero de un caso (o de un cobro que lo abre), para saber si ya salió hacia la entidad. */
export const caseOrigin = (row: { initiativeId: number; organizationId: string; fromEscrow: boolean; contribution: { type: string } }): CaseOrigin => ({
  initiativeId: row.initiativeId,
  organizationId: row.organizationId,
  fromEscrow: row.fromEscrow,
  sponsored: row.contribution.type === 'SPONSORSHIP'
});

/** Para cada caso de la lista (por su `initiativeId` y entidad), si ese dinero ya salió hacia la entidad. Tres lecturas para toda la lista. */
export async function deliveredByCase(db: Db, cases: readonly CaseOrigin[]): Promise<(origin: CaseOrigin) => boolean> {
  if (cases.length === 0) return () => false;
  // Una consulta tras otra: se usa también dentro de la transacción del contracargo y de la del cierre.
  const organizationIds = [...new Set(cases.map((row) => row.organizationId))];
  const payouts = await db.escrowPayout.findMany({ where: { initiativeId: { in: [...new Set(cases.map((row) => row.initiativeId))] }, status: 'EXECUTED' }, select: { initiativeId: true } });
  const campaignSending = await db.escrowPayout.findMany({ where: { organizationId: { in: organizationIds }, status: { in: [...SENDING] } }, select: { organizationId: true } });
  const fundSending = await db.activityFundPayout.findMany({ where: { organizationId: { in: organizationIds }, status: { in: [...SENDING] } }, select: { organizationId: true } });
  const executed = new Set(payouts.map((payout) => payout.initiativeId));
  const sendingOrganizations = new Set([...campaignSending, ...fundSending].map((row) => row.organizationId));
  const fundSendingOrganizations = new Set(fundSending.map((row) => row.organizationId));
  return (origin) =>
    origin.fromEscrow ? !sendingOrganizations.has(origin.organizationId) : executed.has(origin.initiativeId) && !(origin.sponsored && fundSendingOrganizations.has(origin.organizationId));
}

/** La tasa por contracargo vigente; 0 si la consola aún no tiene su fila (primer arranque): un contracargo nunca falla por eso. Aquí, y no en el servicio del motor
 * de reglas, para que el webhook de pagos no cargue los ajustes ni la salud de precios. */
export async function loadChargebackFee(db: Db): Promise<number> {
  return (await db.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: { chargebackFeeCents: true } }))?.chargebackFeeCents ?? 0;
}

/** Si el dinero de un solo caso ya salió hacia la entidad. */
export const isDelivered = async (db: Db, origin: CaseOrigin): Promise<boolean> => (await deliveredByCase(db, [origin]))(origin);

/** Lo que hay en revisión y lo reclamado a entidades, según el libro mayor (Regla 02 §3: todo saldo que se enseña sale de los apuntes). */
export async function chargebackLedgerTotals(db: Db): Promise<{ inReviewCents: number; claimedCents: number }> {
  const [inReview, claimed] = await Promise.all([getAccountBalance(db, 'CHARGEBACKS_IN_REVIEW'), getAccountBalance(db, 'ORG_CLAIMS_RECEIVABLE')]);
  return { inReviewCents: inReview.balanceCents, claimedCents: claimed.balanceCents };
}
