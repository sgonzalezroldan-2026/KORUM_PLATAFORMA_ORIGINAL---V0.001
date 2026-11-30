import type { Prisma } from '@/generated/prisma/client';
import { notifySigners } from '@/core/jobs/notify';
import { tariffTermsSchema, termsFingerprint, type TariffTerms } from '@/core/studio/tariff-terms';
import type { Db } from '@/lib/db';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';

/**
 * Condiciones económicas aceptadas (Sprint 5.18, decisión 87). Quien firma las acepta al publicar desde el Estudio (`PUBLISH`) o al enviar una campaña al 0 %
 * a la revisión de KORUM (`REVIEW`); cada aceptación guarda lo que se le enseñó, entero y con su huella, y queda en la auditoría. Con ellas se guarda el
 * compromiso de destinar lo recaudado solo a lo que describe la campaña, el evento o la venta (Sprint 5.19, decisión 150), que tampoco se retoca. Al publicarse la campaña se
 * marca la aceptación que se aplicó (una por campaña, lo exige la base de datos) y quienes firman reciben por email lo aceptado (`tariff.accepted`): la otra
 * persona firmante sabe así con qué condiciones salió la campaña. Todo se escribe en la transacción de quien llama.
 */

export interface RecordedAcceptance {
  id: number;
  acceptedAt: Date;
}

/** Guarda una aceptación y su rastro. `terms` son las del servidor: ya se comprobó que coinciden con las que vio quien firma. */
export async function recordTariffAcceptance(
  tx: Db,
  signer: Extract<SessionActor, { kind: 'user' }>,
  input: { organizationId: string; initiativeId: number; purpose: 'PUBLISH' | 'REVIEW'; reviewId?: number; terms: TariffTerms; now: Date }
): Promise<RecordedAcceptance> {
  const { terms } = input;
  const row = await tx.tariffAcceptance.create({
    data: {
      initiativeId: input.initiativeId,
      organizationId: input.organizationId,
      purpose: input.purpose,
      reviewId: input.reviewId ?? null,
      acceptedById: signer.userId,
      acceptedAt: input.now,
      termsJson: terms as unknown as Prisma.InputJsonObject,
      fingerprint: termsFingerprint(terms),
      goalCents: terms.goalCents,
      commissionCents: terms.commissionCents,
      maintFeeCents: terms.maintFeeCents,
      gatewayCents: terms.gatewayCents,
      totalRetainedCents: terms.totalRetainedCents,
      // Quien llama ya exigió su casilla del compromiso de destino (decisión 150): sin ella no se llega aquí.
      purposeCommitment: true
    },
    select: { id: true, acceptedAt: true }
  });
  await recordAudit(
    tx,
    signer,
    {
      action: 'studio.tariff_accepted',
      organizationId: input.organizationId,
      targetType: 'Initiative',
      targetId: String(input.initiativeId),
      metadata: {
        initiativeId: input.initiativeId,
        acceptanceId: row.id,
        purpose: input.purpose,
        kind: terms.kind,
        goalCents: terms.goalCents,
        commissionCents: terms.commissionCents,
        maintFeeCents: terms.maintFeeCents,
        gatewayCents: terms.gatewayCents,
        totalRetainedCents: terms.totalRetainedCents,
        purposeCommitment: true,
        ...(terms.bracketBps !== null ? { bracketBps: terms.bracketBps } : {}),
        ...(terms.digitalFeeFixedCents !== null ? { digitalFeeFixedCents: terms.digitalFeeFixedCents, digitalFeeBps: terms.digitalFeeBps } : {})
      }
    },
    { required: true }
  );
  return row;
}

/** Lo aceptado al enviar a revisión una campaña al 0 %: lo que tiene que seguir saliendo al publicarse tras ella. `null` si no consta (revisiones anteriores al 5.18). */
export async function acceptanceOfReview(db: Db, reviewId: number): Promise<{ id: number; terms: TariffTerms; fingerprint: string; acceptedAt: Date } | null> {
  const row = await db.tariffAcceptance.findFirst({ where: { reviewId, purpose: 'REVIEW' }, orderBy: { id: 'desc' }, select: { id: true, termsJson: true, fingerprint: true, acceptedAt: true } });
  if (!row) return null;
  const parsed = tariffTermsSchema.safeParse(row.termsJson);
  return parsed.success ? { id: row.id, terms: parsed.data, fingerprint: row.fingerprint, acceptedAt: row.acceptedAt } : null;
}

/**
 * Marca la aceptación con la que se publicó la campaña y avisa a quienes firman con lo aceptado. Se llama en la transacción que publica, después de publicar:
 * si la campaña ya tenía una aplicada, la base de datos lo rechaza y la publicación entera se deshace.
 */
export async function applyTariffAcceptance(tx: Db, input: { acceptanceId: number; organizationId: string; initiativeId: number; title: string; terms: TariffTerms; acceptedAt: Date; now: Date }): Promise<void> {
  const { count } = await tx.tariffAcceptance.updateMany({ where: { id: input.acceptanceId, initiativeId: input.initiativeId, publishedAt: null }, data: { publishedAt: input.now } });
  if (count !== 1) throw new Error(`La aceptación ${input.acceptanceId} no se puede aplicar a la campaña ${input.initiativeId}.`);
  const { terms } = input;
  await notifySigners(tx, input.organizationId, 'tariff.accepted', String(input.acceptanceId), {
    title: input.title,
    initiativeId: input.initiativeId,
    acceptedAt: input.acceptedAt.toISOString(),
    kind: terms.kind,
    feeMode: terms.feeMode,
    bracketBps: terms.bracketBps,
    digitalFeeUnitCents: terms.digitalFeeUnitCents,
    units: terms.units,
    capped: terms.capped,
    goalCents: terms.goalCents,
    exemptUsedCents: terms.exemptUsedCents,
    commissionCents: terms.commissionCents,
    maintFeeCents: terms.maintFeeCents,
    gatewayCents: terms.gatewayCents,
    totalRetainedCents: terms.totalRetainedCents,
    // Toda aceptación que se aplica lleva el compromiso: la de publicar, por su casilla; la de una campaña al 0 %, por el suyo con lo declarado.
    purposeCommitment: true
  });
}
