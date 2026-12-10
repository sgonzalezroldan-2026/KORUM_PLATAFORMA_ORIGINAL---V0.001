import type { BiInitiativeRow } from '@/core/finance/bi-aggregate';
import { fixHasEffect, type NegativeReturnFixPlan } from '@/core/finance/self-boost';
import type { Db } from '@/lib/db';
import { loadBiSnapshot } from './bi-snapshot';
import { gatewayLineInGoal } from '@/core/finance/gateway-cover-rules';
import { coveredGatewayCostCents } from './gateway-cover.service';
import { previewNegativeReturnFix } from './self-boost.service';

/**
 * Ficha ejecutiva de una iniciativa para el Super-Admin (Sprint 5.2, `sa-init-popup-modal`): los mismos números que la tabla (salen de la misma fila
 * del BI, así que no pueden diferir), su enlace público, los comercios que participan, lo que ya aportó KORUM y lo que se puede hacer ahora.
 * Quien llama ya pasó `authorizeSuperadmin`. Nada de aquí lleva datos de personas: solo importes, estados y nombres de comercio.
 */

export interface PopupSponsor {
  id: number;
  name: string;
  categoryLevel: 'ORO' | 'PLATA' | 'BRONCE';
  status: string;
  amountCents: number;
  feeCents: number;
  isMatchingPool: boolean;
}

/** Auto-Impulso de la campaña (Sprint 5.21, decisiones 81 y 239). */
export interface PopupBoost {
  /** Se puede armar ahora: campaña con presupuesto que recauda, antes de su fecha, sin suspensión ni 🚨 y con sitio para una bonificación. */
  canArm: boolean;
  /** Se puede desarmar ahora: está armado y la campaña sigue recaudando (hasta que la tarea de vencimiento la cierra). */
  canDisarm: boolean;
  armedAt: string | null;
  /** Tope de la bonificación (decisión 81) y lo que falta ahora. */
  capCents: number;
  gapCents: number;
  /** Bonificación aplicada al cerrar (0 si no hay). */
  appliedCents: number;
  appliedAt: string | null;
  /** Auto-Impulsos de antes del Sprint 5.21: dinero de KORUM aportado a la hucha. */
  previous: Array<{ amountCents: number; createdAt: string }>;
}

export interface PopupFix {
  /** El botón cambia algo (tarifas propias de la entidad por debajo de las globales, o cobertura de pasarela en un borrador). */
  available: boolean;
  /** Hay cobertura de pasarela en una campaña ya publicada: no se toca (decisión del promotor, 2026-11-11). */
  publishedLeftUntouched: boolean;
}

/** Una campaña en estos estados ya no se liquida: se devuelve o se devolvió el 100 %. */
const NO_PAYOUT_STATUSES: ReadonlySet<string> = new Set(['REFUNDING', 'REFUNDED', 'CANCELLED']);

/** «KORUM cubre la pasarela» (Sprint 5.20a2, decisión 174). */
export interface PopupGatewayCover {
  /** Se puede poner o quitar: campaña con presupuesto recaudando o conseguida, sin liquidación pedida y con la línea de la pasarela dentro de la meta. */
  available: boolean;
  /** La línea de la pasarela está dentro de la meta; si no (publicada antes con «KORUM asume la pasarela»), KORUM la sigue pagando y la marca no se quita. */
  lineInGoal: boolean;
  covered: boolean;
  /** La línea de la pasarela de la meta, que la entidad recibe al liquidar si KORUM la cubre. */
  lineCents: number;
  /** Lo que KORUM pagaría a PAYCOMET (sin el IVA encima de las campañas nuevas). */
  costCents: number;
  coveredAt: string | null;
  /** La campaña se va a liquidar: devuelta, devolviéndose o cancelada, no (el panel no habla de lo que se retiene al liquidar). */
  settles: boolean;
}

export interface InitiativePopupView {
  row: BiInitiativeRow;
  /** Ruta pública de la ficha (sin idioma: la pantalla la localiza). */
  publicPath: string;
  sponsors: PopupSponsor[];
  boost: PopupBoost;
  fix: PopupFix | null;
  gatewayCover: PopupGatewayCover | null;
}

function fixView(plan: NegativeReturnFixPlan | null): PopupFix {
  return { available: plan !== null && fixHasEffect(plan), publishedLeftUntouched: plan?.publishedLeftUntouched ?? false };
}

export async function loadInitiativePopup(db: Db, initiativeId: number, now: Date = new Date()): Promise<InitiativePopupView | null> {
  const snapshot = await loadBiSnapshot(db, {});
  const row = snapshot.initiatives.find((candidate) => candidate.id === initiativeId);
  if (!row) return null;
  const [sponsors, previous, plan, kind, payouts] = await Promise.all([
    db.sponsor.findMany({
      where: { initiativeId },
      orderBy: [{ tierRank: 'desc' }, { id: 'asc' }],
      select: { id: true, name: true, categoryLevel: true, status: true, amountCents: true, feeGeneratedCents: true, isMatchingPool: true }
    }),
    db.contribution.findMany({ where: { initiativeId, type: 'SELF_BOOST', status: 'COMPLETED' }, orderBy: { id: 'asc' }, select: { amountCents: true, createdAt: true } }),
    row.isNegativeReturnAlert ? previewNegativeReturnFix(db, initiativeId) : Promise.resolve(null),
    db.initiative.findUnique({ where: { id: initiativeId }, select: { ticketSubtype: true, format: true, absorbsGatewayCostByKorum: true, gatewayFeeCents: true, gatewayVatOnTop: true, gatewayCoveredAt: true, goalCents: true, costMatCents: true, costInstCents: true, contingencyBps: true, bracketFeeCents: true, maintFeeCents: true, selfBoostArmedAt: true, selfBoostCents: true, selfBoostAppliedAt: true, resizePoll: { select: { status: true } } } }),
    db.escrowPayout.count({ where: { initiativeId } })
  ]);
  // Solo en una campaña con presupuesto (decisión 33: una taquilla o una venta de vales no tienen comisión por tramos que bonificar), que recauda y antes de su
  // fecha; ni con la campaña o la entidad suspendidas (Sprint 5.10d) ni con 🚨 (se corrige por sus precios). El servidor lo vuelve a comprobar.
  const armedAt = kind?.selfBoostArmedAt ?? null;
  const budget = kind?.format === 'BUDGET' && kind.ticketSubtype === null;
  const fundraising = row.status === 'FUNDRAISING' && budget;
  const canArm = fundraising && armedAt === null && new Date(row.closesAt).getTime() > now.getTime() && row.suspended !== true && !row.isNegativeReturnAlert && row.selfBoostCapCents > 0;
  return {
    row,
    publicPath: `/${row.organizationSlug}/iniciativas/${row.id}`,
    sponsors: sponsors.map((sponsor) => ({ id: sponsor.id, name: sponsor.name, categoryLevel: sponsor.categoryLevel, status: sponsor.status, amountCents: sponsor.amountCents, feeCents: sponsor.feeGeneratedCents, isMatchingPool: sponsor.isMatchingPool })),
    boost: {
      canArm,
      canDisarm: fundraising && armedAt !== null && new Date(row.closesAt).getTime() > now.getTime(),
      armedAt: armedAt?.toISOString() ?? null,
      capCents: row.selfBoostCapCents,
      gapCents: row.missingTo100Cents,
      appliedCents: kind?.selfBoostCents ?? 0,
      appliedAt: kind?.selfBoostAppliedAt?.toISOString() ?? null,
      previous: previous.map((boost) => ({ amountCents: boost.amountCents, createdAt: boost.createdAt.toISOString() }))
    },
    fix: row.isNegativeReturnAlert ? fixView(plan) : null,
    gatewayCover:
      kind && kind.format === 'BUDGET' && kind.ticketSubtype === null
        ? {
            // Ni en una campaña rehecha por votación: su reparto ya se calculó con la marca de entonces (el servidor lo rechaza, `RESIZED`).
            // Ni con la línea fuera de la meta (`LINE_OUTSIDE_GOAL`): quitarla retendría al liquidar un dinero que nunca se pidió a las familias.
            available: (row.status === 'FUNDRAISING' || row.status === 'GOAL_REACHED') && kind.resizePoll?.status !== 'CLOSED_APPROVED' && payouts === 0 && gatewayLineInGoal(kind),
            // Rehecha por votación, sus líneas se repartieron de nuevo (la pasarela cubierta queda fuera de la meta nueva): el motivo es la votación (`locked`).
            lineInGoal: kind.resizePoll?.status === 'CLOSED_APPROVED' || gatewayLineInGoal(kind),
            covered: kind.absorbsGatewayCostByKorum,
            lineCents: kind.gatewayFeeCents,
            costCents: coveredGatewayCostCents(kind),
            coveredAt: kind.gatewayCoveredAt?.toISOString() ?? null,
            settles: !NO_PAYOUT_STATUSES.has(row.status)
          }
        : null
  };
}
