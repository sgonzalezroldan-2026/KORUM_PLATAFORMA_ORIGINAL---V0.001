import type { DossierContributionView } from './dossier-model';
import type { DossierSheet as Sheet } from './dossier-sheet';

/**
 * Apartados propios del expediente de una aportación (Sprint 5.8b): el cobro, los avisos firmados de Paycomet dichos con palabras y las liquidaciones que
 * lo han enviado. Solo existe en la consola. Los textos llegan traducidos; aquí solo hay maquetación.
 */

function operationText(sheet: Sheet, transactionType: string): string {
  const { t } = sheet.texts;
  return ['1', '2', '106'].includes(transactionType) ? t(`operations.${transactionType}`) : t('operations.other', { type: transactionType || '?' });
}

export function contributionSection(sheet: Sheet, contribution: DossierContributionView) {
  const { t } = sheet.texts;
  sheet.heading(t('sections.contribution'));
  sheet.row('labels.contribution', String(contribution.id));
  sheet.row('labels.type', t(`contributionTypes.${contribution.type}`));
  sheet.row('labels.status', sheet.capital(t(`contributionStatuses.${contribution.status}`)));
  sheet.row('labels.createdAt', sheet.moment(contribution.createdAt));
  sheet.row('labels.method', t(`methods.${contribution.method}`));
  const payer = contribution.payer;
  sheet.row('labels.payer', payer.kind === 'sponsor' ? t('payer.sponsor', { name: payer.name }) : t(`payer.${payer.kind}`));
  sheet.row('labels.amount', sheet.money(contribution.amountCents));
  sheet.row('labels.guarantee', sheet.money(contribution.guaranteeCents));
  sheet.row('labels.totalCharged', sheet.money(contribution.totalChargedCents));
  if (contribution.matchedBonusCents > 0) sheet.row('labels.matchedBonus', sheet.money(contribution.matchedBonusCents));
  if (contribution.ticketQuantity !== null) sheet.row('labels.ticketQuantity', String(contribution.ticketQuantity));
  const refunded = sheet.money(contribution.refundedCents);
  sheet.row('labels.refunded', contribution.refundedCents === 0 ? t('values.notRefunded') : contribution.refundedAt ? t('values.refunded', { amount: refunded, date: sheet.moment(contribution.refundedAt) }) : refunded);
  sheet.row('labels.order', contribution.order ?? t('none'));
  sheet.row('labels.authCode', contribution.authCode ?? t('none'));
  sheet.row('labels.fiscalYear', String(contribution.fiscalYear));
  sheet.row('labels.taxCertificate', sheet.yesNo(contribution.wantsTaxCertificate));
  sheet.text(t('contributionPrivacy'));

  sheet.heading(t('sections.notifications'));
  if (contribution.notifications.length === 0) sheet.text(t('empty.notifications'));
  for (const notice of contribution.notifications) {
    sheet.bullet(
      t('notificationLine', {
        date: sheet.moment(notice.receivedAt),
        operation: operationText(sheet, notice.transactionType),
        result: notice.response === 'OK' ? t('responses.ok') : t('responses.other', { response: notice.response || '?' }),
        amount: notice.amountCents === null ? t('none') : sheet.money(notice.amountCents),
        status: t(`notificationStatuses.${notice.status}`)
      })
    );
  }

  sheet.heading(t('sections.contributionSplits'));
  if (contribution.splits.length === 0) sheet.text(t('empty.contributionSplits'));
  for (const split of contribution.splits) {
    sheet.bullet(t(`contributionSplitLine.${split.source}`, { id: split.payoutId, amount: sheet.money(split.amountCents), status: t(`splitStatuses.${split.status}`), date: sheet.momentOrNotYet(split.executedAt) }));
  }

  // Lo que se presenta al banco en un contracargo (Sprint 5.19b, decisión 72): la prueba de que el pase se usó y el caso, si lo hay.
  if (contribution.ticketQuantity !== null) {
    sheet.heading(t('sections.checkIns'));
    if (contribution.checkIns.length === 0) sheet.text(t('empty.checkIns'));
    for (const read of contribution.checkIns) {
      sheet.bullet(t(read.accepted ? 'checkInLine.accepted' : 'checkInLine.refused', { date: sheet.moment(read.at), quantity: read.quantity }) + (read.offline ? ` ${t('checkInLine.offline')}` : ''));
    }
  }
  if (contribution.chargebackCase) {
    const item = contribution.chargebackCase;
    sheet.heading(t('sections.chargebackCase'));
    sheet.row('labels.chargebackReference', item.reference);
    sheet.row('labels.chargebackOpenedAt', sheet.moment(item.openedAt));
    sheet.row('labels.chargebackInReview', sheet.money(item.amountCents));
    sheet.row('labels.chargebackClaimable', sheet.money(item.claimableCents));
    sheet.row('labels.chargebackOutcome', item.outcome ? t(`chargebackOutcomes.${item.outcome}`) : t('chargebackOutcomes.OPEN'));
    if (item.resolvedAt) sheet.row('labels.chargebackResolvedAt', sheet.moment(item.resolvedAt));
  }
}
