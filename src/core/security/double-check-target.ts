import { createInitiativeFromIdea } from '@/core/ideas/idea-conversion';
import { isPayoutInvoiceValid, payoutRequestAgainReason } from '@/core/payouts/campaign-payout-rules';
import type { Db } from '@/lib/db';
import type { SignatureTarget } from './double-check-email';
import { evaluateDoubleCheck, type DoubleCheckContext, type StoredSignature } from './double-check-evaluation';
import { activityFundTargetDigest, ideaTargetDigest, payoutDigestFor } from './signature-hash';

/**
 * Lo que se firma, bloqueado y tal como está ahora (separado de `double-check.service.ts` en el Sprint 5.19a2, Regla 04 §3): la idea, la liquidación de una
 * campaña o la del Fondo de actividades, con su huella, si sigue abierta a firmas y qué impide firmarla. Bloquear la fila ordena a dos firmantes simultáneos,
 * y a una firma frente a la entrega automática, que bloquea la misma fila antes de mirar las firmas.
 */

export interface LockedTarget {
  context: DoubleCheckContext;
  open: boolean;
  block: 'PROVIDER_INVOICE_MISSING' | 'DESTINATION_ACCOUNT_MISSING' | null;
  signatures: Array<StoredSignature & { signerIpHash: string | null; targetDigest: string; membershipId: number }>;
}

/** Bloquea el objetivo (dos firmantes a la vez se ordenan) y devuelve lo que se firma tal como está ahora. */
export async function lockTarget(tx: Db, secret: string, target: SignatureTarget, now: Date): Promise<LockedTarget> {
  if (target.targetType === 'IDEA_APPROVAL') {
    const idea = await tx.idea.update({ where: { id: target.ideaId }, data: { votes: { increment: 0 } }, include: { doubleCheckSignatures: true } });
    const context = { organizationId: idea.organizationId, targetType: target.targetType, targetId: idea.id, targetDigest: ideaTargetDigest(secret, idea) };
    return { context, open: idea.phase === 'DOUBLE_CHECK' && idea.expiresAt > now, block: null, signatures: idea.doubleCheckSignatures };
  }
  if (target.targetType === 'ACTIVITY_FUND_PAYOUT') {
    const fund = await tx.activityFundPayout.update({
      where: { id: target.fundPayoutId },
      data: { amountCents: { increment: 0 } },
      include: { signatures: true, splits: { select: { sponsorId: true, amountCents: true } }, organization: { select: { paycometSplitId: true } } }
    });
    const account = fund.organization.paycometSplitId;
    // Una entrega automática (Sprint 5.19a2) no lleva destino escrito ni admite firmas: nace y se aprueba en la misma transacción, y aquí está siempre cerrada.
    // La que la deuda se lleva entera (Sprint 5.20c2b) tampoco: la cierra la plataforma sin firmas, al pedirla o desde la tarea diaria.
    const context = { organizationId: fund.organizationId, targetType: target.targetType, targetId: fund.id, targetDigest: activityFundTargetDigest(secret, fund, account) };
    return { context, open: fund.status === 'PENDING_DOUBLE_CHECK' && fund.autoDeliveredAt === null && fund.closedByDebtAt === null, block: account ? null : 'DESTINATION_ACCOUNT_MISSING', signatures: fund.signatures };
  }
  const payout = await tx.escrowPayout.update({
    where: { id: target.payoutId },
    data: { netPaidCents: { increment: 0 } },
    include: {
      signatures: true,
      organization: { select: { paycometSplitId: true } },
      providerInvoiceFile: { select: { sha256: true, organizationId: true, purpose: true, deletedAt: true } }
    }
  });
  const account = payout.organization.paycometSplitId;
  const context = { organizationId: payout.organizationId, targetType: target.targetType, targetId: payout.id, targetDigest: payoutDigestFor(secret, payout, account) };
  // El justificante es opcional (Sprint 5.19, decisión 149), pero el adjunto forma parte de lo firmado: vale si es de esta entidad, se subió como justificante
  // de una liquidación y sigue guardado (heredado del Sprint 2.2); no basta con que haya un id.
  const block = payout.providerInvoiceFileId !== null && !isPayoutInvoiceValid(payout.providerInvoiceFile, payout.organizationId) ? 'PROVIDER_INVOICE_MISSING' : !account ? 'DESTINATION_ACCOUNT_MISSING' : null;
  // Solo se firma una liquidación hacia la cuenta de la entidad y con el destino del dinero confirmado por quien la pidió: si no, se pide de nuevo antes.
  return { context, open: payout.status === 'PENDING_DOUBLE_CHECK' && payoutRequestAgainReason(payout) === null, block, signatures: payout.signatures };
}

/**
 * Convierte las ideas que ya esperaban solo la firma de Dirección cuando la entidad pasa a firma única (auditoría de seguridad del 5.2, M2): su firma
 * ya era válida, pero la conversión solo ocurre al firmar y Dirección ya no puede volver a firmar. Dentro de la transacción del cambio de modo, con la
 * entidad bloqueada; vuelve a evaluarlo todo con el modo vigente. Devuelve las iniciativas creadas.
 */
export async function convertReadyIdeas(tx: Db, secret: string, organizationId: string, now: Date): Promise<number[]> {
  // Se bloquean antes las ideas candidatas: una firma que se esté completando a la vez termina primero y la consulta siguiente ya la ve (auditoría de seguridad, H2).
  await tx.idea.updateMany({ where: { organizationId, phase: 'DOUBLE_CHECK' }, data: { votes: { increment: 0 } } });
  const ideas = await tx.idea.findMany({ where: { organizationId, phase: 'DOUBLE_CHECK', expiresAt: { gt: now }, doubleCheckSignatures: { some: { signerRole: 'DIRECTOR' } } }, orderBy: { id: 'asc' }, select: { id: true } });
  const created: number[] = [];
  for (const { id } of ideas) {
    const target: SignatureTarget = { targetType: 'IDEA_APPROVAL', ideaId: id };
    const locked = await lockTarget(tx, secret, target, now);
    if (!locked.open) continue;
    if (!(await evaluateDoubleCheck(tx, secret, locked.context, locked.signatures)).complete) continue;
    await tx.idea.update({ where: { id }, data: { phase: 'CONVERTED' } });
    const { initiativeId } = await createInitiativeFromIdea(tx, id, now);
    await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId, action: 'idea.converted', targetType: 'IDEA_APPROVAL', targetId: String(id), metadataJson: { initiativeId, reason: 'SIGNATURE_MODE_SINGLE' } } });
    created.push(initiativeId);
  }
  return created;
}
