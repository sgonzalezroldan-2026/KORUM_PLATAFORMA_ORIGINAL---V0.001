import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import {
  authInvitation,
  authMagicLink,
  authOtp,
  gatePinRevoked,
  initiativeExpired,
  initiativeGoalReached,
  model182Reminder,
  privacyInactivityNotice,
  splitWindowExpired,
  splitWindowExpiring,
  taxCertificateReady
} from './definitions-operations';
import { contributionReceipt, doubleCheckPending, refundIssued, ticketPass } from './definitions-transactions';
import { voucherNoProductReceipt, voucherPass } from './definitions-vouchers';
import { voucherCancelledBuyer, voucherChanged, voucherExpiryReminder, voucherSaleClosed, voucherValidityChanged } from './definitions-voucher-notices';
import { accountEmailChangeCode, accountEmailChanged, accountPasskeyAdded, supportReceived, supportReplied } from './definitions-account';
import { ideaCenterReplied, ideaQuorumReached } from './definitions-ideas';
import { pledgeCancelled, pledgeCharged, pledgeFailed, pledgeFeeRefundCancelled, pledgeSkipped, pledgeTermsChange } from './definitions-pledge';
import { activityFundPaid, activityFundReceived, activityFundReminder, sponsorAwaitingDecision, sponsorLateReceived, sponsorToEntityFund } from './definitions-activity-fund';
import { sponsorCreditPool, sponsorReassigned, sponsorRejected, sponsorRenewalInvite, sponsorRenewalLink, sponsorRenewalNotice, sponsorRenewed, sponsorWelcome } from './definitions-sponsors';
import { sponsorBadgeEnded, sponsorDecisionReminder, sponsorEntityInvoice, sponsorInvoiceReminder, sponsorReceived, sponsorTacitlyAdmitted } from './definitions-sponsor-deadlines';
import { sponsorAmplified, sponsorDonationReceived, sponsorDonationThanks, sponsorModeChanged } from './definitions-sponsor-modes';
import { kybHolderNotice, orgKybStatus, signerHandover } from './definitions-team';
import { platformMessage } from './definitions-platform';
import { imageRemovedByKorum, supportFollowUp, supportImageClosedByKorum, supportImageRemoval, supportImageRemovalKorum, supportImageRequestClosed, supportReplyHidden, supportReplyRestored, supportReportDecided } from './definitions-support';
import { exemptionExpiringSoon, exemptionGranted, medalLevelUp } from './definitions-medals';
import { referralExemptionCancelled, referralExemptionChanged, referralExemptionGranted } from './definitions-referral';
import { adminDailySummary, entityCampaignPace, entityNoCampaign } from './definitions-reminders';
import { exemptReviewApproved, exemptReviewRejected, exemptReviewSubmitted } from './definitions-exempt-review';
import { tariffAccepted, tariffChanged } from './definitions-tariffs';
import { chargebackCaseOpened, chargebackCaseResolved, chargebackCaseReviewed, chargebackReviewReturnSent } from './definitions-chargeback';
import { gatewayCovered, gatewayUncovered } from './definitions-gateway-cover';
import { orgStanding } from './definitions-standing';
import { activityFundAutoDelivered, activityFundReleased, orgGeneralEmailChanged, payoutAutoDelivered, payoutReleased } from './definitions-releases';
import { legalChangeNotice, legalPrivacyChange } from './definitions-legal';
import { debtAdjusted, debtCollected, debtCreated, debtFullCollection, debtFundCollected, debtOverdue, debtPaymentChargedBack, debtPaymentReceived, debtReminder, debtRulesChanged } from './definitions-debts';
import { korumPaymentChargedBack, korumPaymentReceived, korumServiceRequested, korumServiceWithdrawn } from './definitions-korum-payments';
import { initiativeAchievementPhotos, initiativeFinalHoursSupporter, initiativeGoalReachedSupporter, payoutChanged, payoutExecuted } from './definitions-achievements';
import { eventCancelledBuyer, eventChanged, eventDateReached, eventRescheduledBuyer, gateRefundedPassUsed } from './definitions-events';
import { expiredDecisionReminder, initiativeExpiredDecided, initiativeExpiredSupporter, initiativeRefundingSupporter, initiativeResizeClosed, initiativeResizePoll, initiativeResizeResult } from './definitions-resize';

/**
 * Catálogo de plantillas (`templateKey` → definición). Las claves son las de EXPERIENCIA_DE_PRODUCTO §4. Una clave que no está aquí no
 * se puede enviar: la bandeja marca el mensaje como fallido y abre una alerta en lugar de reintentarlo para siempre.
 */

export class InvalidPayloadError extends Error {
  constructor(templateKey: string, issues: string[]) {
    super(`El mensaje ${templateKey} no tiene la forma esperada: ${issues.join('; ')}`);
    this.name = 'InvalidPayloadError';
  }
}

export interface RegisteredTemplate {
  secretFields: readonly string[];
  needs: TemplateDefinition<unknown>['needs'];
  sender: NonNullable<TemplateDefinition<unknown>['sender']>;
  invoice: boolean;
  reminderOptOut: boolean;
  /** Si al enviarlo ya no tiene sentido, se cancela (Sprint 5.25a). Sin ella, siempre sale. */
  stillRelevant: (context: Pick<TemplateContext, 'organization' | 'initiative'>, now: Date) => boolean;
  build: (rawPayload: unknown, context: TemplateContext) => Promise<EmailContent>;
}

function register<Payload>(templateKey: string, definition: TemplateDefinition<Payload>): [string, RegisteredTemplate] {
  return [
    templateKey,
    {
      secretFields: definition.secretFields ?? [],
      needs: definition.needs,
      sender: definition.sender ?? 'organization',
      invoice: definition.invoice ?? false,
      reminderOptOut: definition.reminderOptOut ?? false,
      stillRelevant: definition.stillRelevant ?? (() => true),
      build: async (rawPayload, context) => {
        const parsed = definition.schema.safeParse(rawPayload);
        // Solo la ruta del campo, nunca su valor: el payload puede llevar enlaces o códigos de un solo uso.
        if (!parsed.success) throw new InvalidPayloadError(templateKey, parsed.error.issues.map((issue) => issue.path.join('.') || '(raíz)'));
        return definition.build(parsed.data, context);
      }
    }
  ];
}

const ENTRIES = [
  register('auth.magicLink', authMagicLink),
  register('auth.otp', authOtp),
  register('auth.invitation', authInvitation),
  register('contribution.receipt', contributionReceipt),
  register('ticket.pass', ticketPass),
  register('voucher.pass', voucherPass),
  register('voucher.noProductReceipt', voucherNoProductReceipt),
  register('voucher.saleClosed', voucherSaleClosed),
  register('voucher.changed', voucherChanged),
  register('voucher.cancelledBuyer', voucherCancelledBuyer),
  register('voucher.validityChanged', voucherValidityChanged),
  register('voucher.expiryReminder', voucherExpiryReminder),
  register('gate.pinRevoked', gatePinRevoked),
  register('initiative.goalReached', initiativeGoalReached),
  register('initiative.expired', initiativeExpired),
  register('refund.issued', refundIssued),
  register('doubleCheck.pending', doubleCheckPending),
  register('split.windowExpiring', splitWindowExpiring),
  register('split.windowExpired', splitWindowExpired),
  register('sponsor.renewalNotice', sponsorRenewalNotice),
  register('sponsor.welcome', sponsorWelcome),
  register('sponsor.rejected', sponsorRejected),
  register('sponsor.renewalLink', sponsorRenewalLink),
  register('sponsor.renewed', sponsorRenewed),
  register('sponsor.reassigned', sponsorReassigned),
  register('sponsor.creditPool', sponsorCreditPool),
  register('sponsor.renewalInvite', sponsorRenewalInvite),
  register('sponsor.toEntityFund', sponsorToEntityFund),
  register('sponsor.awaitingDecision', sponsorAwaitingDecision),
  register('sponsor.lateReceived', sponsorLateReceived),
  register('sponsor.donationThanks', sponsorDonationThanks),
  register('sponsor.amplified', sponsorAmplified),
  register('sponsor.modeChanged', sponsorModeChanged),
  register('sponsor.donationReceived', sponsorDonationReceived),
  // Sprint 5.16c: plazos de los comercios en publicidad, factura de la entidad y fin del distintivo.
  register('sponsor.received', sponsorReceived),
  register('sponsor.decisionReminder', sponsorDecisionReminder),
  register('sponsor.tacitlyAdmitted', sponsorTacitlyAdmitted),
  register('sponsor.invoiceReminder', sponsorInvoiceReminder),
  register('sponsor.entityInvoice', sponsorEntityInvoice),
  register('sponsor.badgeEnded', sponsorBadgeEnded),
  register('activityFund.received', activityFundReceived),
  register('activityFund.reminder', activityFundReminder),
  register('activityFund.paid', activityFundPaid),
  register('activityFund.autoDelivered', activityFundAutoDelivered),
  register('tax.certificateReady', taxCertificateReady),
  register('model182.reminder', model182Reminder),
  register('privacy.inactivityNotice', privacyInactivityNotice),
  register('account.passkeyAdded', accountPasskeyAdded),
  register('account.emailChangeCode', accountEmailChangeCode),
  register('account.emailChanged', accountEmailChanged),
  register('support.received', supportReceived),
  register('support.replied', supportReplied),
  // Sprint 5.24a: conversación de soporte, denuncias e imágenes.
  register('support.followUp', supportFollowUp),
  register('support.imageRemoval', supportImageRemoval),
  register('support.imageRemovalKorum', supportImageRemovalKorum),
  register('support.imageClosedByKorum', supportImageClosedByKorum),
  register('support.replyRestored', supportReplyRestored),
  register('support.replyHidden', supportReplyHidden),
  register('support.reportDecided', supportReportDecided),
  register('support.imageRequestClosed', supportImageRequestClosed),
  register('image.removedByKorum', imageRemovedByKorum),
  register('platform.message', platformMessage),
  register('legal.changeNotice', legalChangeNotice),
  register('legal.privacyChange', legalPrivacyChange),
  register('pledge.charged', pledgeCharged),
  register('pledge.skipped', pledgeSkipped),
  register('pledge.failed', pledgeFailed),
  register('pledge.cancelled', pledgeCancelled),
  register('pledge.feeRefundCancelled', pledgeFeeRefundCancelled),
  register('pledge.termsChange', pledgeTermsChange),
  register('idea.quorumReached', ideaQuorumReached),
  register('idea.centerReplied', ideaCenterReplied),
  register('signer.handover', signerHandover),
  register('org.kybStatus', orgKybStatus),
  register('org.standing', orgStanding),
  register('kyb.holderNotice', kybHolderNotice),
  register('payout.executed', payoutExecuted),
  register('payout.autoDelivered', payoutAutoDelivered),
  register('medal.levelUp', medalLevelUp),
  register('exemption.granted', exemptionGranted),
  register('exemption.expiringSoon', exemptionExpiringSoon),
  register('referral.exemptionGranted', referralExemptionGranted),
  register('referral.exemptionChanged', referralExemptionChanged),
  register('referral.exemptionCancelled', referralExemptionCancelled),
  register('exemptReview.submitted', exemptReviewSubmitted),
  register('exemptReview.approved', exemptReviewApproved),
  register('exemptReview.rejected', exemptReviewRejected),
  register('tariff.accepted', tariffAccepted),
  register('tariff.changed', tariffChanged),
  register('payout.changed', payoutChanged),
  register('chargeback.caseOpened', chargebackCaseOpened),
  register('chargeback.caseResolved', chargebackCaseResolved),
  register('chargeback.caseReviewed', chargebackCaseReviewed),
  register('chargeback.reviewReturnSent', chargebackReviewReturnSent),
  register('debt.created', debtCreated),
  register('debt.reminder', debtReminder),
  register('debt.overdue', debtOverdue),
  register('debt.fullCollection', debtFullCollection),
  register('debt.collected', debtCollected),
  register('debt.fundCollected', debtFundCollected),
  register('debt.adjusted', debtAdjusted),
  register('debt.paymentReceived', debtPaymentReceived),
  register('debt.paymentChargedBack', debtPaymentChargedBack),
  register('korum.paymentReceived', korumPaymentReceived),
  register('korum.paymentChargedBack', korumPaymentChargedBack),
  register('korum.serviceRequested', korumServiceRequested),
  register('korum.serviceWithdrawn', korumServiceWithdrawn),
  register('debt.rulesChanged', debtRulesChanged),
  register('gateway.covered', gatewayCovered),
  register('gateway.uncovered', gatewayUncovered),
  register('payout.released', payoutReleased),
  register('activityFund.released', activityFundReleased),
  register('org.generalEmailChanged', orgGeneralEmailChanged),
  register('initiative.goalReachedSupporter', initiativeGoalReachedSupporter),
  register('initiative.achievementPhotos', initiativeAchievementPhotos),
  register('initiative.finalHoursSupporter', initiativeFinalHoursSupporter),
  register('initiative.expiredDecided', initiativeExpiredDecided),
  register('initiative.resizeClosed', initiativeResizeClosed),
  register('initiative.resizePoll', initiativeResizePoll),
  register('initiative.resizeResult', initiativeResizeResult),
  register('initiative.refundingSupporter', initiativeRefundingSupporter),
  register('initiative.expiredSupporter', initiativeExpiredSupporter),
  register('expired.decisionReminder', expiredDecisionReminder),
  register('event.dateReached', eventDateReached),
  register('event.changed', eventChanged),
  register('event.cancelledBuyer', eventCancelledBuyer),
  register('event.rescheduledBuyer', eventRescheduledBuyer),
  register('gate.refundedPassUsed', gateRefundedPassUsed),
  // Sprint 5.25d: recordatorios a las entidades y resumen diario al Super-Admin.
  register('entity.campaignPace', entityCampaignPace),
  register('entity.noCampaign', entityNoCampaign),
  register('admin.dailySummary', adminDailySummary)
];

export const TEMPLATE_CATALOG: ReadonlyMap<string, RegisteredTemplate> = new Map(ENTRIES);

/** Campos secretos de un mensaje (vacío si la plantilla no existe): se borran de la bandeja al enviarlo o cancelarlo. */
export function secretFieldsOf(templateKey: string): readonly string[] {
  return TEMPLATE_CATALOG.get(templateKey)?.secretFields ?? [];
}
