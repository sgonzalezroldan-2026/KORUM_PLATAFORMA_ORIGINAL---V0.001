import type { DossierData } from './dossier-model';
import { termsTextKind } from '@/core/studio/tariff-terms';
import type { DossierSheet as Sheet } from './dossier-sheet';

/**
 * Apartados del expediente con las condiciones económicas aceptadas y los textos anteriores de la ficha (Sprint 5.18, decisión 87 y `L-096`). Los textos llegan
 * traducidos (`audit.dossier.terms.*`); aquí solo hay maquetación.
 */
export function termsSection(sheet: Sheet, data: DossierData) {
  const { t } = sheet.texts;
  const { accepted, textVersions, totalTextVersions } = data.terms;
  sheet.heading(t('sections.terms'));
  if (!accepted) {
    sheet.text(t('terms.none'));
  } else {
    sheet.row('terms.acceptedAt', sheet.moment(accepted.acceptedAt));
    sheet.row('terms.publishedAt', sheet.moment(accepted.publishedAt));
    if (accepted.purpose === 'REVIEW') sheet.text(t('terms.viaReview'));
    sheet.row('terms.goal', sheet.money(accepted.goalCents));
    if (accepted.kind === 'BUDGET') {
      if (accepted.exemptUsedCents > 0) sheet.row('terms.exempt', sheet.money(accepted.exemptUsedCents));
      sheet.item(`${t('terms.commission', { rate: sheet.percent(accepted.bracketBps ?? 0) })}: ${sheet.money(accepted.commissionCents)}`);
    } else {
      sheet.item(`${t(`terms.digitalFee.${accepted.kind}`)}: ${sheet.money(accepted.digitalFeeUnitCents ?? 0)}`);
      sheet.item(`${t(`terms.digitalFeeTotal.${termsTextKind(accepted)}`, { units: accepted.units ?? 0 })}: ${sheet.money(accepted.commissionCents)}`);
    }
    sheet.row('terms.maint', sheet.money(accepted.maintFeeCents));
    sheet.row(accepted.kind === 'BUDGET' ? 'terms.gateway' : 'terms.gatewayCovered', sheet.money(accepted.gatewayCents));
    sheet.row(accepted.kind === 'BUDGET' ? 'terms.total' : `terms.totalSale.${termsTextKind(accepted)}`, sheet.money(accepted.totalRetainedCents));
    // El compromiso de quien publicó (Sprint 5.19, decisión 150): lo publicado antes no lo llevaba y no se dice nada.
    if (accepted.purposeCommitment) sheet.text(t(`terms.purposeCommitment.${accepted.kind}`));
  }

  sheet.heading(t('sections.textVersions'));
  if (textVersions.length === 0) {
    sheet.text(t('terms.noTextVersions'));
    return;
  }
  if (totalTextVersions > textVersions.length) sheet.text(t('terms.textVersionsTruncated', { shown: textVersions.length, total: totalTextVersions }));
  for (const version of textVersions) {
    const from = version.validFrom ? sheet.moment(version.validFrom) : t('terms.sincePublication');
    sheet.intro(t('terms.textVersion', { from, to: sheet.moment(version.replacedAt) }));
    sheet.item(version.description, '    ');
    if (version.rewardEnabled && version.rewardText) sheet.item(t('terms.reward', { reward: version.rewardText }), '    ');
    sheet.item(t('terms.breakdownShown', { shown: sheet.yesNo(version.showPublicBreakdown) }), '    ');
  }
}
