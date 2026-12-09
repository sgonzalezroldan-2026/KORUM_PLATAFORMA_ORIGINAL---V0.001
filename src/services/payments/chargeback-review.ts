import { evidenceDueDate } from '@/core/finance/chargeback-case-review-rules';
import { chargebackFeeLines, claimableCentsOf, KORUM_SHARE_ACCOUNTS, type ChargebackCaseKindKey } from '@/core/finance/chargeback-review-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { PAYIN_KINDS } from '@/core/finance/payment-journals';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import { notifySigners } from '@/core/jobs/notify';
import type { Db } from '@/lib/db';
import { writeAudit } from '@/services/audit/audit.service';
import { caseOrigin, isDelivered, loadChargebackFee } from '@/services/admin/chargeback-delivery';

/**
 * Lo que pasa al asentar un contracargo de algo ya liquidado o ya devuelto (Sprint 5.19b, decisión 53; tasas, decisión 72), dentro de la transacción del aviso de
 * PAYCOMET, con la iniciativa ya bloqueada:
 *
 * - **La tasa** de PAYCOMET (motor de reglas, 0 € por defecto) se asienta como coste de KORUM con cada contracargo, liquidado o no.
 * - **El caso** (`ChargebackCase`) se abre con lo que quedó en revisión y lo que de ello llegó a la entidad. Alerta en la consola y, si algo llegó a la entidad,
 *   email a quienes firman pidiendo la información que ayude a discutirlo con el banco (contestan desde el buzón prioritario de su panel). Sin datos de quien
 *   pagó: ni en el email, ni en la alerta, ni en la auditoría.
 */

interface ChargedContribution {
  id: number;
  type: string;
  totalChargedCents: number;
  organizationId: string;
  initiativeId: number;
  createdAt: Date;
  paycometOrder: string | null;
}

/** Asienta la tasa del contracargo si la consola la tiene configurada. Devuelve lo asentado (0 si nada). Repetirlo no asienta dos veces. */
export async function postChargebackFeeInTx(tx: Db, contribution: ChargedContribution, at: Date): Promise<number> {
  const feeCents = await loadChargebackFee(tx);
  if (feeCents <= 0) return 0;
  await postJournal(tx, {
    idempotencyKey: `payment:chargeback-fee:${contribution.id}`,
    kind: 'CHARGEBACK_FEE',
    description: `Tasa de PAYCOMET por el contracargo de ${contribution.paycometOrder ?? contribution.id}`,
    organizationId: contribution.organizationId,
    initiativeId: contribution.initiativeId,
    contributionId: contribution.id,
    paycometReference: contribution.paycometOrder,
    occurredAt: at,
    createdById: 'webhook',
    lines: chargebackFeeLines(contribution.organizationId, feeCents)
  });
  return feeCents;
}

/** Cuándo confirmó PAYCOMET el cobro: la fecha de su asiento (la del inicio del pago puede ser del día anterior). */
async function chargedAtOf(tx: Db, contribution: ChargedContribution): Promise<Date> {
  const payin = await tx.ledgerJournal.findFirst({ where: { contributionId: contribution.id, kind: { in: [...PAYIN_KINDS] } }, orderBy: { id: 'asc' }, select: { occurredAt: true } });
  return payin?.occurredAt ?? contribution.createdAt;
}

/** Lo que cobró KORUM para sí en ese cobro, según su asiento (no según la configuración de hoy). */
async function korumShareOf(tx: Db, contributionId: number): Promise<number> {
  const sum = await tx.escrowLedgerEntry.aggregate({
    where: { direction: 'CREDIT', account: { in: [...KORUM_SHARE_ACCOUNTS] }, journal: { contributionId, kind: { in: [...PAYIN_KINDS] } } },
    _sum: { amountCents: true }
  });
  return sum._sum.amountCents ?? 0;
}

/**
 * Abre el caso de un contracargo con dinero en revisión. `fromEscrow`: el asiento salió de la hucha (un comercio cuyo dinero se movió y en parte ya se liquidó),
 * así que todo lo que está en revisión era de la entidad. Devuelve el caso.
 */
export async function openChargebackCaseInTx(
  tx: Db,
  input: { contribution: ChargedContribution; kind: ChargebackCaseKindKey; inReviewCents: number; fromEscrow: boolean; feeCents: number; at: Date }
): Promise<{ id: number; claimableCents: number }> {
  const { contribution, kind, inReviewCents, at } = input;
  const korumShareCents = kind === 'SETTLED' && !input.fromEscrow ? await korumShareOf(tx, contribution.id) : 0;
  const claimableCents = claimableCentsOf({ kind, inReviewCents, fromEscrow: input.fromEscrow, korumShareCents });
  const chargedAt = await chargedAtOf(tx, contribution);
  const created = await tx.chargebackCase.create({
    data: {
      contributionId: contribution.id,
      organizationId: contribution.organizationId,
      initiativeId: contribution.initiativeId,
      kind,
      chargedCents: contribution.totalChargedCents,
      amountCents: inReviewCents,
      claimableCents,
      fromEscrow: input.fromEscrow,
      feeCents: input.feeCents,
      chargedAt,
      openedAt: at
    },
    select: { id: true }
  });
  await raiseAlert(
    tx,
    {
      type: 'CHARGEBACK_IN_REVIEW',
      severity: 'WARNING',
      dedupeKey: `CHARGEBACK_IN_REVIEW:case:${created.id}`,
      organizationId: contribution.organizationId,
      targetType: 'ChargebackCase',
      targetId: String(created.id),
      detail: { initiativeId: contribution.initiativeId, amountCents: inReviewCents, claimableCents, kind }
    },
    at
  );
  // Solo se pide información a la entidad si algo de ese dinero le llegó: si no, el caso no le afecta. Y solo consta que se le pidió si salió algún email. El
  // email dice si ese dinero ya se le envió o si su liquidación aún se está enviando.
  const sent = claimableCents > 0 && (await isDelivered(tx, caseOrigin({ ...contribution, fromEscrow: input.fromEscrow, contribution })));
  const asked =
    claimableCents > 0 &&
    (await notifySigners(tx, contribution.organizationId, 'chargeback.caseOpened', `case:${created.id}`, { caseId: created.id, initiativeId: contribution.initiativeId, contributionId: contribution.id, amountCents: claimableCents, chargedAt: chargedAt.toISOString(), sent, evidenceDue: evidenceDueDate(at) })) > 0;
  if (asked) await tx.chargebackCase.update({ where: { id: created.id }, data: { entityAskedAt: at } });
  await writeAudit(tx, {
    actorType: 'WEBHOOK',
    organizationId: contribution.organizationId,
    // Lo que no le afecta (nada de ese dinero le llegó) no sale en su registro de actividad: solo en la consola.
    action: claimableCents > 0 ? 'chargeback.case_opened' : 'chargeback.case_opened_internal',
    targetType: 'ChargebackCase',
    targetId: String(created.id),
    metadata: { kind, amountCents: inReviewCents, claimableCents, feeCents: input.feeCents, entityAsked: asked, initiativeId: contribution.initiativeId, contributionId: contribution.id }
  });
  return { id: created.id, claimableCents };
}
