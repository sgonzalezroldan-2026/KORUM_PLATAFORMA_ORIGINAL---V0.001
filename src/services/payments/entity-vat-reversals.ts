import { getAccountBalance } from '@/core/finance/ledger-balances';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { fundLevelCents, placeEntityVat, type EntityVatPlacement } from '@/core/sponsors/sponsor-mode-rules';
import type { Db } from '@/lib/db';

/**
 * Deshacer el IVA de la entidad de un comercio en modo publicidad (Sprint 5.16a). Su cobro lo dejó en la espera (`SPONSOR_ENTITY_VAT`) y, al admitirlo, pasó
 * al Fondo de actividades de la entidad, que puede haberlo liquidado ya. Una devolución o un contracargo lo sacan de donde esté: de la espera, del Fondo (sin
 * tocar el nivel del comercio que también pueda estar allí) o, si ya salió hacia la entidad, lo asume KORUM (`CHARGEBACK_LOSSES`), como cualquier dinero ya
 * liquidado. Funciones dentro de la transacción de quien llama, con la campaña del cobro ya bloqueada.
 */

/** Lo que un comercio tiene en el Fondo de actividades y cuánto de lo que entró era su nivel (bolsa vencida). */
async function fundPartsOf(db: Db, organizationId: string, sponsorId: number): Promise<{ balanceCents: number; levelDepositedCents: number }> {
  const [{ balanceCents }, deposits] = await Promise.all([
    getAccountBalance(db, 'ORG_ACTIVITY_FUND', { organizationId, sponsorId }),
    db.activityFundDeposit.aggregate({ where: { sponsorId, kind: 'EXPIRED_POOL' }, _sum: { amountCents: true } })
  ]);
  return { balanceCents: Math.max(0, balanceCents), levelDepositedCents: deposits._sum.amountCents ?? 0 };
}

/** La parte del Fondo de un comercio que es su **nivel** (no el IVA de la entidad): la que cuenta al deshacer un comercio reasignado. */
export async function fundLevelOf(db: Db, organizationId: string, sponsorId: number): Promise<number> {
  const parts = await fundPartsOf(db, organizationId, sponsorId);
  return fundLevelCents(parts.balanceCents, parts.levelDepositedCents);
}

/** Dónde está hoy el IVA de la entidad de un comercio. */
export async function entityVatPlacementOf(db: Db, organizationId: string, sponsorId: number, vatCents: number): Promise<EntityVatPlacement> {
  const [{ balanceCents: holdCents }, fund] = await Promise.all([getAccountBalance(db, 'SPONSOR_ENTITY_VAT', { organizationId, sponsorId }), fundPartsOf(db, organizationId, sponsorId)]);
  return placeEntityVat({ vatCents, holdCents, fundBalanceCents: fund.balanceCents, fundLevelDepositedCents: fund.levelDepositedCents });
}

/** Las líneas (al haber, como un cobro) que dicen dónde está cada céntimo del IVA de la entidad. */
function placementLines(placement: EntityVatPlacement, organizationId: string, sponsorId: number): JournalLine[] {
  const lines: JournalLine[] = [];
  if (placement.fromHoldCents > 0) lines.push({ account: 'SPONSOR_ENTITY_VAT', direction: 'CREDIT', amountCents: placement.fromHoldCents, organizationId, sponsorId });
  if (placement.fromFundCents > 0) lines.push({ account: 'ORG_ACTIVITY_FUND', direction: 'CREDIT', amountCents: placement.fromFundCents, organizationId, sponsorId });
  if (placement.goneCents > 0) lines.push({ account: 'CHARGEBACK_LOSSES', direction: 'CREDIT', amountCents: placement.goneCents, organizationId });
  return lines;
}

/**
 * Sustituye la línea del IVA de la entidad de un cobro que se deshace por dónde está hoy ese dinero. Las líneas son un «cobro virtual» (al haber): quien
 * llama las refleja al debe. Un cobro sin IVA de la entidad (donación, o publicidad anterior al Sprint 5.16a) queda igual.
 */
export async function placeEntityVatLines(db: Db, lines: readonly JournalLine[]): Promise<JournalLine[]> {
  const vatLine = lines.find((line) => line.account === 'SPONSOR_ENTITY_VAT' && line.direction === 'CREDIT');
  if (!vatLine) return [...lines];
  if (!vatLine.sponsorId || !vatLine.organizationId) throw new Error('El IVA de la entidad de un cobro no lleva su comercio ni su entidad.');
  const placement = await entityVatPlacementOf(db, vatLine.organizationId, vatLine.sponsorId, vatLine.amountCents);
  return [...lines.filter((line) => line !== vatLine), ...placementLines(placement, vatLine.organizationId, vatLine.sponsorId)];
}

/**
 * Cuando el cobro ya no está en la hucha y KORUM asume la pérdida (`KORUM_LOSS`), el IVA de la entidad que siga en la espera o en el Fondo **sale de allí**
 * (si no, la entidad podría liquidar después un IVA cuyo cobro ya volvió al banco). Devuelve los cargos y cuánto de la pérdida cubren.
 */
export async function entityVatLossDebits(db: Db, sponsor: { id: number; organizationId: string; entityVatCents: number }): Promise<{ lines: JournalLine[]; recoveredCents: number }> {
  if (sponsor.entityVatCents === 0) return { lines: [], recoveredCents: 0 };
  const placement = await entityVatPlacementOf(db, sponsor.organizationId, sponsor.id, sponsor.entityVatCents);
  const lines: JournalLine[] = placementLines({ ...placement, goneCents: 0 }, sponsor.organizationId, sponsor.id).map((line) => ({ ...line, direction: 'DEBIT' as const }));
  return { lines, recoveredCents: placement.fromHoldCents + placement.fromFundCents };
}
