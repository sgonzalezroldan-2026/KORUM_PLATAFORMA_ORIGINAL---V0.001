import { DOSSIER_TEXT_VERSION_LIMIT, type DossierTerms } from '@/core/dossier/dossier-model';
import { purposeCommittedIn, tariffTermsSchema } from '@/core/studio/tariff-terms';
import type { Db } from '@/lib/db';

/**
 * Condiciones aceptadas y textos anteriores de una campaña para su expediente (Sprint 5.18, decisión 87 y `L-096`). Solo lectura; quien llama ya pasó la
 * guardia de la entidad o de la consola. Van en los tres expedientes: el de la campaña, el de una liquidación (con qué condiciones se retuvo) y el de una
 * aportación (qué decía la ficha cuando se pagó, para una reclamación o un contracargo).
 */
export async function loadDossierTerms(db: Db, initiativeId: number): Promise<DossierTerms> {
  const [acceptance, versions, totalTextVersions] = await Promise.all([
    db.tariffAcceptance.findFirst({ where: { initiativeId, publishedAt: { not: null } }, select: { acceptedAt: true, publishedAt: true, purpose: true, termsJson: true, purposeCommitment: true } }),
    db.initiativeTextVersion.findMany({
      where: { initiativeId },
      orderBy: { id: 'desc' },
      take: DOSSIER_TEXT_VERSION_LIMIT,
      select: { validFrom: true, replacedAt: true, description: true, rewardText: true, rewardEnabled: true, showPublicBreakdown: true }
    }),
    db.initiativeTextVersion.count({ where: { initiativeId } })
  ]);
  const parsed = acceptance ? tariffTermsSchema.safeParse(acceptance.termsJson) : null;
  const accepted =
    acceptance && acceptance.publishedAt && parsed?.success
      ? {
          acceptedAt: acceptance.acceptedAt,
          publishedAt: acceptance.publishedAt,
          purpose: acceptance.purpose,
          kind: parsed.data.kind,
          bracketBps: parsed.data.bracketBps,
          digitalFeeUnitCents: parsed.data.digitalFeeUnitCents,
          units: parsed.data.units,
          capped: parsed.data.capped,
          goalCents: parsed.data.goalCents,
          exemptUsedCents: parsed.data.exemptUsedCents,
          commissionCents: parsed.data.commissionCents,
          maintFeeCents: parsed.data.maintFeeCents,
          gatewayCents: parsed.data.gatewayCents,
          totalRetainedCents: parsed.data.totalRetainedCents,
          purposeCommitment: purposeCommittedIn(acceptance)
        }
      : null;
  return { accepted, textVersions: versions.reverse(), totalTextVersions };
}
