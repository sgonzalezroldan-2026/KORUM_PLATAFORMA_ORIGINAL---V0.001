import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeyring } from '@/core/security/crypto';
import { verifyPassSignature, verifyPassViewSignature } from '@/core/ticketing/qr-signature';
import type { Db } from '@/lib/db';
import { BrevoEmailProvider } from '@/services/email/brevo-email-provider';
import { EmailConfigurationError, type EmailMessage, type EmailSendError } from '@/services/email/email-provider';
import { retryDelayMs } from '@/services/email/outbox-processor';
import { isUndeliverableAddress, scrubSecrets, SECRET_MESSAGE_DEFAULT_TTL_MS, secretsExpired } from '@/services/email/outbox-secrets';
import { PreviewEmailProvider } from '@/services/email/preview-email-provider';
import { getEmailProvider } from '@/services/email/provider-factory';
import { InvalidPayloadError, secretFieldsOf, TEMPLATE_CATALOG } from '@/services/email/templates/catalog';
import { renderEmail, UnknownTemplateError, type RenderEmailInput } from '@/services/email/render-email';
import { buildPublicUrl } from '@/services/email/templates/translator';
import { invalidateSettingsCache } from '@/services/settings/settings.service';

vi.mock('@/config/env', () => ({ getEnv: () => ({ PAYCOMET_MODE: process.env.PAYCOMET_MODE ?? 'mock' }) }));

const QR_SECRET = 'unit-qr-hmac-secret-0123456789-abcdefghij';
const APP_URL = 'https://korum.test';
const LOCALES = ['es', 'ca', 'en'] as const;
const NOW = new Date('2026-11-04T10:00:00.000Z');
const IN_3_DAYS = new Date(NOW.getTime() + 3 * 86_400_000).toISOString();
const PASS_UUID = randomUUID();

const ORGANIZATION = { name: 'AMPA Colegio Sol', legalName: 'AMPA del Colegio Sol', slug: 'colegio-sol' };
const initiative = (ticketSubtype: 'EVENT' | 'VOUCHER' | null = null) => ({
  id: 7,
  title: 'Techar el patio',
  closesAt: new Date('2026-12-19T00:00:00.000Z'),
  goalCents: 120_000,
  raisedCents: 90_000,
  totalContributions: 48,
  ticketSubtype,
  ticketVenue: ticketSubtype === 'EVENT' ? 'Salón de actos' : null,
  // Una venta de vales lleva su validez (Sprint 5.14b): el email la dice.
  voucherValidUntil: ticketSubtype === 'VOUCHER' ? new Date('2027-01-10T22:59:00.000Z') : null
});

/** Un payload válido por plantilla. Si se añade una plantilla al catálogo sin ejemplo aquí, el test de cobertura falla. */
const SAMPLES: Record<string, unknown> = {
  'auth.magicLink': { url: 'https://korum.test/auth/verify?t=abc123', minutes: 15 },
  'auth.invitation': { url: 'https://korum.test/invitacion#t=abc.def', hours: 72, organizationName: 'CEIP Cervantes', roleLabel: 'Presidencia del AFA' },
  'auth.otp': { code: '123456', minutes: 10 },
  'contribution.receipt': { initiativeId: 7, amountCents: 2_500, guaranteeCents: 150, totalCents: 2_650, reference: 'KOR-2026-0001', groupName: '3º de Primaria', fiscalCertificate: true },
  'ticket.pass': { passUuid: PASS_UUID, serialCode: 'PASE-2026-000012', initiativeId: 7, quantity: 2 },
  'voucher.pass': { passUuid: PASS_UUID, serialCode: 'VALE-2026-000013', initiativeId: 7, quantity: 3 },
  'voucher.noProductReceipt': { initiativeId: 7, equivalentVouchers: 3, amountCents: 600, feeCents: 57, guaranteeCents: 0, totalCents: 657, reference: 'KV0123456789ABCDEF' },
  'voucher.saleClosed': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', outcome: 'SETTLE', vouchersSold: 42, raisedCents: 8_400 },
  'voucher.changed': { initiativeId: 7, change: 'DATES', closesAt: IN_3_DAYS, validUntil: IN_3_DAYS, validity: 'SHORTENED' },
  'voucher.cancelledBuyer': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', settled: false },
  'voucher.validityChanged': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', validUntil: IN_3_DAYS, passUuid: PASS_UUID, refundUntil: IN_3_DAYS },
  'voucher.expiryReminder': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', validUntil: IN_3_DAYS, passUuid: PASS_UUID },
  'gate.pinRevoked': { initiativeId: 7 },
  'initiative.goalReached': { initiativeId: 7 },
  'initiative.expired': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', raisedCents: 90_000, goalCents: 120_000 },
  'refund.issued': { initiativeId: 7, amountCents: 2_650 },
  'doubleCheck.pending': { targetType: 'IDEA_APPROVAL', targetTitle: 'Techar el patio', token: 'T'.repeat(43), otp: '654321', expiresAt: IN_3_DAYS },
  'split.windowExpiring': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', daysLeft: 15 },
  'split.windowExpired': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', daysLeft: -2 },
  'sponsor.renewalNotice': { sponsorId: 3, amountCents: 25_000, badgeExpiresAt: IN_3_DAYS, expiresAt: IN_3_DAYS, token: `3.1798761600000.${'b'.repeat(64)}` },
  'sponsor.renewalLink': { sponsorId: 3, amountCents: 25_000, badgeExpiresAt: IN_3_DAYS, expiresAt: IN_3_DAYS, token: `3.1798761600000.${'b'.repeat(64)}` },
  'sponsor.renewed': { sponsorId: 4, level: 'PLATA', amountCents: 25_000, expiresAt: IN_3_DAYS, placed: ['Toldos para el patio'], order: 'KR0123456789ABCDEF', sig: 'a'.repeat(64) },
  'sponsor.reassigned': { sponsorId: 3, amountCents: 25_000, titles: ['Biblioteca de aula', 'Huerto escolar'], more: 1 },
  'sponsor.creditPool': { sponsorId: 3, amountCents: 25_000, deadline: IN_3_DAYS, manual: false },
  'tax.certificateReady': { fiscalYear: 2026 },
  'model182.reminder': { fiscalYear: 2026 },
  'privacy.inactivityNotice': { eraseOn: IN_3_DAYS },
  'account.passkeyAdded': {},
  'account.emailChangeCode': { code: '482913', minutes: 10 },
  'account.emailChanged': { changedAt: '2026-11-21T10:00:00.000Z', revertUrl: 'https://korum.test/cuenta/recuperar-email#t=00000000-0000-4000-8000-000000000000.secreto', expiresAt: '2026-12-05T10:00:00.000Z', days: 14 },
  'support.received': { ticketCode: 'TCK-7K3M9Q', rectification: true, answeredBy: 'SUPERADMIN' },
  'support.replied': { ticketCode: 'TCK-7K3M9Q', organization: 'CEIP Cervantes' },
  'support.followUp': { ticketCode: 'TCK-7K3M9Q', orgSlug: 'ceip-cervantes', reopened: true },
  'support.imageRemoval': { ticketCode: 'TCK-7K3M9Q', orgSlug: 'ceip-cervantes', deadline: IN_3_DAYS },
  'support.imageRemovalKorum': { ticketCode: 'TCK-7K3M9Q', organization: 'CEIP Cervantes', deadline: IN_3_DAYS, removeBy: IN_3_DAYS },
  'support.replyRestored': { ticketCode: 'TCK-7K3M9Q', orgSlug: 'ceip-cervantes' },
  'support.imageClosedByKorum': { ticketCode: 'TCK-7K3M9Q', orgSlug: 'ceip-cervantes', outcome: 'REMOVED' },
  'support.replyHidden': { ticketCode: 'TCK-7K3M9Q', orgSlug: 'ceip-cervantes', reason: 'PERSONAL_DATA' },
  'support.reportDecided': { ticketCode: 'TCK-7K3M9Q', organization: 'CEIP Cervantes', hidden: true },
  'support.imageRequestClosed': { ticketCode: 'TCK-7K3M9Q', organization: 'CEIP Cervantes', outcome: 'REMOVED' },
  'image.removedByKorum': { orgSlug: 'ceip-cervantes', image: 'AFTER', name: 'Toldos para el patio', reason: 'FAMILY_REQUEST' },
  'legal.changeNotice': { document: 'contrato-de-encargo', version: '2026-12-01', effectiveAt: '2026-12-31T09:00:00.000Z', urgent: true },
  'legal.privacyChange': { version: '2026-12-01.1', changeSummary: 'Añadimos un proveedor de envío de emails en la Unión Europea.' },
  'platform.message': { organization: 'CEIP Cervantes', subject: 'Una novedad sobre vuestra campaña', message: 'Hola.\n\nHemos revisado la documentación de vuestra entidad y todo está en orden.\n\nUn saludo.' },
  'pledge.charged': { initiativeId: 1, amountCents: 1_000, feeCents: 25, totalCents: 1_025, reference: 'KH0123456789ABCDEF', cycle: 2, totalMonths: 9, fiscalCertificate: true },
  'pledge.skipped': { amountCents: 1_000, cycle: 3, totalMonths: 9 },
  'pledge.failed': { amountCents: 1_000, cycle: 4, reason: 'CHARGE_FAILED' },
  'pledge.cancelled': { reason: 'WITHDRAWAL_REQUEST', feeRefundCents: 35 },
  'pledge.feeRefundCancelled': { feeCents: 25, chargedCents: 1_025, via: 'CHARGEBACK' },
  'pledge.termsChange': { version: '2026-12-01', effectiveAt: IN_3_DAYS, changeSummary: 'Baja la gestión de Mi Hucha.' },
  'idea.quorumReached': { ideaId: 503, alias: '#FAM-4821', ideaTitle: 'Toldos para el patio' },
  'idea.centerReplied': { ideaId: 503, alias: '#FAM-4821', kind: 'REPLY' },
  'sponsor.welcome': { sponsorId: 3, level: 'ORO', matching: true, expiresAt: IN_3_DAYS, order: 'KS0123456789ABCDEF', sig: 'a'.repeat(64) },
  'sponsor.rejected': { sponsorId: 3, reason: 'Ya tenemos una panadería patrocinando esta campaña.', refundCents: 29_538, rectified: true, order: 'KS0123456789ABCDEF', sig: 'a'.repeat(64) },
  'signer.handover': { stage: 'REQUESTED', role: 'COSIGNER', roleLabel: 'Tesorería del AMPA', leaving: true },
  // Resultado de la revisión del KYB (Sprint 5.2).
  'org.kybStatus': { stage: 'REJECTED', note: 'Falta la página con la firma del acta fundacional.' },
  'org.standing': { stage: 'SUSPENDED', occurredAt: '2026-11-27T10:00:00.000Z', initiativeTitle: 'Pizarras digitales', reason: 'KYB_DOCUMENTS', facts: 'El certificado de titularidad de la cuenta no coincide con la razón social.', correctionDeadline: '2026-12-15T23:59:59.000Z', supportEmail: 'soporte@korum.example' },
  'kyb.holderNotice': { documentId: 12 },
  // Fondo de actividades e invitación a renovar (Sprint 4.2f).
  'sponsor.renewalInvite': { sponsorId: 3, amountCents: 25_000, badgeExpiresAt: IN_3_DAYS, expiresAt: IN_3_DAYS, token: `3.1798761600000.${'b'.repeat(64)}` },
  'sponsor.toEntityFund': { sponsorId: 3, amountCents: 25_000 },
  'sponsor.awaitingDecision': { sponsorId: 3, amountCents: 25_000, deadline: IN_3_DAYS },
  'sponsor.lateReceived': { sponsorId: 3, amountCents: 25_000 },
  // Comercios en dos modos (Sprint 5.16a).
  'sponsor.donationThanks': { sponsorId: 3, amountCents: 25_000, matching: true, late: false, order: 'KS0123456789ABCDEF', sig: 'a'.repeat(64) },
  'sponsor.amplified': { sponsorId: 3, amountCents: 25_000, level: 'ORO', expiresAt: IN_3_DAYS, order: 'KS0123456789ABCDEF', sig: 'a'.repeat(64) },
  'sponsor.modeChanged': { mode: 'ADVERTISING', changedAt: '2026-11-27T10:00:00.000Z' },
  'sponsor.donationReceived': { sponsorId: 3, initiativeId: 1, amountCents: 25_000, late: false, business: 'Ferretería Sol', contactPerson: 'Ana Soler', email: 'ana@sol.example', phone: '600 11 22 33' },
  // Plazos de los comercios en publicidad (Sprint 5.16c).
  'sponsor.received': { sponsorId: 3, amountCents: 25_000, deadline: IN_3_DAYS, termsVersion: '2026-11-28' },
  'sponsor.decisionReminder': { sponsorId: 3, amountCents: 25_000, deadline: IN_3_DAYS, days: 3 },
  'sponsor.tacitlyAdmitted': { sponsorId: 3, amountCents: 25_000 },
  'sponsor.invoiceReminder': { sponsorId: 3, amountCents: 25_000, entityVatCents: 5_250, days: 7 },
  'sponsor.entityInvoice': { sponsorId: 3, replaced: false, order: 'KS0123456789ABCDEF', sig: 'a'.repeat(64), expiresAt: IN_3_DAYS },
  'sponsor.badgeEnded': { sponsorId: 3, endedAt: IN_3_DAYS },
  'activityFund.received': { amountCents: 25_000, deadline: IN_3_DAYS },
  'activityFund.reminder': { amountCents: 25_000, deadline: IN_3_DAYS },
  'activityFund.paid': { payoutId: 4, amountCents: 25_000 },
  // Liquidación de campañas y avisos a quienes aportaron (Sprint 4.4a).
  'payout.executed': { initiativeId: 7, payoutId: 12, amountCents: 561_000, destinationType: 'PROVIDER' },
  'payout.changed': { initiativeId: 7, payoutId: 12 },
  // Firma única: aviso de cada liberación al email general de la entidad, y aviso a la dirección anterior cuando ese email cambia (Sprint 5.19, decisión 37).
  'payout.released': { initiativeId: 7, payoutId: 12, amountCents: 561_000, signedBy: 'Marta Soler · Presidencia del club' },
  'activityFund.released': { payoutId: 4, amountCents: 25_000, signedBy: 'Marta Soler · Presidencia del club' },
  'org.generalEmailChanged': { removed: false, occurredAt: '2026-11-30T10:00:00.000Z' },
  // Entrega automática (Sprint 5.19a2, decisión 148): a quienes firman y al email general de la entidad.
  'payout.autoDelivered': { initiativeId: 7, payoutId: 12, amountCents: 561_000 },
  'activityFund.autoDelivered': { payoutId: 4, amountCents: 25_000 },
  // Contracargo de algo ya liquidado (Sprint 5.19b, decisión 53): a quienes firman, sin datos de quien pagó.
  'chargeback.caseOpened': { caseId: 12, initiativeId: 7, amountCents: 2_500, chargedAt: '2026-10-02T10:00:00.000Z' },
  'chargeback.caseResolved': { caseId: 12, initiativeId: 7, outcome: 'CLAIMED_FROM_ENTITY', amountCents: 2_500, reason: 'EVENT_NOT_HELD', explanation: 'El evento anunciado para el 4 de octubre no se celebró y no se avisó a las familias.' },
  // Revisión de un contracargo cerrado (Sprint 5.20c3c, N35): a quienes firman y al email general.
  'chargeback.caseReviewed': { caseId: 12, debtId: 9, initiativeId: 7, outcome: 'IN_FAVOR', explanation: 'La entidad ha demostrado que el evento se celebró en la fecha anunciada.', forgivenCents: 1_500, returnCents: 1_000, debtOutstandingCents: 0, outstandingCents: 0 },
  'chargeback.reviewReturnSent': { caseId: 12, debtId: 9, initiativeId: 7, amountCents: 1_000, reference: 'KORUM-CB-12' },
  // Deudas de la entidad (Sprint 5.20c, decisiones 190 a 194): a quienes firman y al email general, sin datos de quien pagó.
  'debt.created': { debtId: 9, initiativeId: 7, origin: 'REFUND_CHARGE', amountCents: 3_210, dueAt: '2027-01-03T22:59:00.000Z' },
  'debt.reminder': { debtId: 9, initiativeId: 7, origin: 'REFUND_CHARGE', amountCents: 3_210, dueAt: '2027-01-03T22:59:00.000Z', daysLeft: 7 },
  'debt.overdue': { debtId: 9, initiativeId: 7, origin: 'CHARGEBACK_CLAIM', amountCents: 2_500, dueAt: '2027-01-03T22:59:00.000Z' },
  'debt.fullCollection': { debtId: 9, initiativeId: 7, origin: 'CHARGEBACK_CLAIM', amountCents: 2_500, dueAt: '2027-01-03T22:59:00.000Z' },
  'debt.collected': { initiativeId: 7, payoutId: 12, collectedCents: 1_000, netPaidCents: 40_000, outstandingCents: 2_210 },
  // Lo descontado de una liquidación del Fondo de actividades (Sprint 5.20c2b).
  'debt.fundCollected': { fundPayoutId: 5, collectedCents: 1_000, netPaidCents: 24_000, outstandingCents: 2_210 },
  'debt.adjusted': { debtId: 9, initiativeId: 7, change: 'REDUCED', explanation: 'Acordado con la Presidencia tras revisar las devoluciones.', amountCents: 1_000, outstandingCents: 2_210 },
  // Pago de las deudas desde el panel (Sprint 5.20c2, decisiones 188 y 203): justificante y contracargo del pago.
  'debt.paymentReceived': { paymentId: 4, order: 'KE0123456789ABCDEF', method: 'CARD', amountCents: 2_500, appliedCents: 2_000, excessCents: 500, outstandingCents: 1_210, debts: [{ debtId: 9, cents: 2_000 }] },
  'debt.paymentChargedBack': { paymentId: 4, order: 'KE0123456789ABCDEF', amountCents: 2_500, reversedCents: 2_000, paidAt: '2026-12-20T10:00:00.000Z', outstandingCents: 3_210, blocked: true },
  // Pagos a KORUM que no son una deuda (Sprint 5.20c4, decisiones 232 a 234): justificante, contracargo, servicio pedido y retirado.
  'korum.paymentReceived': { paymentId: 5, order: 'KE0123456789ABCDEF', purpose: 'SERVICE', method: 'BIZUM', amountCents: 12_100, appliedCents: 12_100, excessCents: 0, serviceId: 3, concept: 'Formación para el equipo de la entidad', baseCents: 10_000, vatCents: 2_100, invoiceIssued: true },
  'korum.paymentChargedBack': { paymentId: 5, order: 'KE0123456789ABCDEF', purpose: 'VOLUNTARY', amountCents: 2_500, paidAt: '2026-12-20T10:00:00.000Z' },
  'korum.serviceRequested': { serviceId: 3, concept: 'Formación para el equipo de la entidad', baseCents: 10_000, vatCents: 2_100, totalCents: 12_100 },
  'korum.serviceWithdrawn': { serviceId: 3, concept: 'Formación para el equipo de la entidad', totalCents: 12_100, explanation: 'Lo retiramos porque ya se pagó por transferencia fuera de la plataforma.' },
  // Umbrales de deuda propios de una entidad, más exigentes (Sprint 5.20c2b, decisión 209).
  'debt.rulesChanged': {
    before: { termDays: 30, fullCollectionDays: 60, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 },
    after: { termDays: 20, fullCollectionDays: 45, smallCents: 10_000, inTermBps: 3_000, overdueBps: 5_000 },
    stricter: ['termDays', 'fullCollectionDays', 'inTermBps'],
    own: true,
    explanation: 'Deudas anteriores pagadas tarde, según las condiciones para entidades (§7.6).'
  },
  // Medallas que suben solas (Sprint 5.18a).
  'medal.levelUp': { rank: 2, grantCents: 50_000, availableCents: 70_000, campaigns: 2, period: '2026-2027', grantLastDay: '2027-02-28' },
  // Exenciones con plazo (Sprint 5.18a2): lo que hay sin comisión y hasta cuándo, y el recordatorio de los 15 días.
  'exemption.granted': { parts: [{ kind: 'DEFAULT', cents: 100_000, lastDay: '2026-12-01' }, { kind: 'MEDAL', cents: 50_000, lastDay: '2026-12-01' }] },
  'exemption.expiringSoon': { parts: [{ kind: 'DEFAULT', cents: 40_000, lastDay: '2026-12-01' }] },
  // Exención por recomendación (Sprint 5.25e, decisión 84): concedida, cambiada y anulada por KORUM.
  'referral.exemptionGranted': { referredName: 'AMPA Sorolla', cents: 10_000, lastDay: '2027-03-17' },
  'referral.exemptionChanged': { referredName: 'AMPA Sorolla', beforeCents: 10_000, cents: 15_000, lastDay: '2027-03-17', explanation: 'Campaña de bienvenida al barrio.' },
  'referral.exemptionCancelled': { referredName: 'AMPA Sorolla', beforeCents: 10_000, cents: 0, lastDay: '2027-03-17', explanation: 'Las dos entidades comparten la misma junta directiva.' },
  // Revisión de las campañas al 0 % (Sprint 5.18a3): acuse, aprobada (o publicada sola, o sin publicar con su motivo) y no aprobada.
  'exemptReview.submitted': { title: 'Colonias de 5º', lastDay: '2026-12-04', initiativeId: 7 },
  'exemptReview.approved': { title: 'Colonias de 5º', initiativeId: 7, automatic: false, published: false, failure: 'CLOSING_PAST', note: 'Todo correcto' },
  'exemptReview.rejected': { title: 'Colonias de 5º', initiativeId: 7, reason: 'UNCLEAR_PURPOSE', note: 'Indicad el albergue y el día de la salida.' },
  // «KORUM cubre la pasarela» (Sprint 5.20a2, decisión 174).
  'gateway.covered': { title: 'Colonias de 5º', initiativeId: 7, amountCents: 1_200, note: 'Campaña solidaria de arranque' },
  'gateway.uncovered': { title: 'Colonias de 5º', initiativeId: 7, amountCents: 1_200, note: '' },
  // Tarifas (Sprint 5.18): las condiciones aceptadas al publicar y el aviso de un cambio de tarifas.
  'tariff.accepted': {
    title: 'Toldos para el patio',
    initiativeId: 7,
    acceptedAt: '2026-12-01T10:30:00.000Z',
    kind: 'BUDGET',
    feeMode: null,
    bracketBps: 500,
    digitalFeeUnitCents: null,
    units: null,
    goalCents: 587_400,
    exemptUsedCents: 100_000,
    commissionCents: 22_500,
    maintFeeCents: 0,
    gatewayCents: 9_900,
    totalRetainedCents: 32_400
  },
  'tariff.changed': {
    scope: 'GLOBAL',
    effectiveAt: '2026-12-01T10:30:00.000Z',
    changes: [
      { key: 't1Bps', from: 500, to: 450 },
      { key: 'maintActive', from: false, to: true },
      { key: 'bracketMode', from: 'FLAT', to: 'MARGINAL' },
      { key: 'exemptionValidityMonths', from: 3, to: 4 }
    ]
  },
  'initiative.goalReachedSupporter': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' },
  'initiative.achievementPhotos': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' },
  // Campañas vencidas: decisión, votación de redimensionamiento, resultado y aviso de reembolso (Sprint 4.4b).
  'initiative.expiredDecided': { initiativeId: 7, decision: 'RESIZE_VOTE', closesAt: IN_3_DAYS },
  'initiative.resizeClosed': { initiativeId: 7, outcome: 'PROJECT', newGoalCents: 210_000, option: 'Comprar 14 tablets con lo recaudado' },
  'initiative.resizePoll': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', pollId: 3, closesAt: IN_3_DAYS, voteToken: '3.41.' + 'a'.repeat(64) },
  'initiative.resizeResult': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', option: 'Comprar 14 tablets con lo recaudado', newGoalCents: 210_000 },
  'initiative.refundingSupporter': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' },
  // Sprint 5.17: la devolución automática empieza al comienzo (en España) del 15 de diciembre; el último día para decidir es el 14.
  'initiative.expiredSupporter': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', refundAt: '2026-12-14T23:00:00.000Z' },
  // Últimas 72 horas, a quien ya aportó (Sprint 5.25a, R-07, decisión 82).
  'initiative.finalHoursSupporter': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' },
  'expired.decisionReminder': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', daysLeft: 7, refundAt: '2026-12-14T23:00:00.000Z' },
  // Eventos con entradas: llega la fecha, cancelación y cambio de fecha (Sprint 5.13).
  'event.dateReached': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', outcome: 'SETTLE', ticketsSold: 40, raisedCents: 20_000 },
  'event.changed': { initiativeId: 7, change: 'RESCHEDULED', newDate: IN_3_DAYS, refundUntil: IN_3_DAYS },
  'event.cancelledBuyer': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' },
  'event.rescheduledBuyer': { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', rescheduleId: 2, previousDate: IN_3_DAYS, newDate: IN_3_DAYS, refundUntil: IN_3_DAYS, expiresAt: IN_3_DAYS, refundToken: '2.41.' + 'a'.repeat(64) },
  'gate.refundedPassUsed': { initiativeId: 7, serialCode: 'PASE-2026-000041', scannedAt: IN_3_DAYS },
  // Recordatorios a la entidad y resumen diario al Super-Admin (Sprint 5.25d, R-26 y R-31).
  'entity.campaignPace': { initiativeId: 7, campaigns: [{ initiativeId: 7, title: 'Toldos del patio', raisedCents: 20_000, goalCents: 100_000, closesAt: IN_3_DAYS, stage: 'CAMPAIGN_CLOSING' }] },
  'entity.noCampaign': { stage: 'NO_CAMPAIGN_FIRST', forProfitSchool: false },
  'admin.dailySummary': { day: '2026-10-05', criticalAlerts: 1, pricingCritical: 0, splitsToResolve: 0, documentsLate: 2, supportWaiting: 0, exemptReviews: 3, exemptReviewsDueSoon: 1, boost: 0, negative: 0 }
};

const render = (templateKey: string, locale: (typeof LOCALES)[number], overrides: Partial<RenderEmailInput> = {}) =>
  renderEmail({ templateKey, locale, payload: SAMPLES[templateKey], createdAt: NOW, appUrl: APP_URL, organization: ORGANIZATION, initiative: initiative(), qrSecret: QR_SECRET, ...overrides });

describe('Sprint 5.19b · contracargo de algo ya liquidado', () => {
  it('al abrirse: qué ha pasado, que no se descuenta nada, cómo contestar citando la referencia y el botón al buzón prioritario; nunca quién pagó', async () => {
    for (const locale of LOCALES) {
      const opened = await render('chargeback.caseOpened', locale);
      expect(opened.subject, locale).toContain('CB-12');
      expect(opened.text, locale).toContain('CB-12');
      expect(opened.text, locale).toContain(`${APP_URL}${locale === 'es' ? '' : `/${locale}`}/panel/colegio-sol/soporte#support-korum`);
    }
    const opened = await render('chargeback.caseOpened', 'es');
    expect(opened.text).toContain('No se os descuenta nada');
    expect(opened.text).toMatch(/25,00\s€ os llegaron y ya se os habían liquidado/);
    expect(opened.text).not.toContain('@');
  });

  it('al cerrarse: el resultado con su motivo y la explicación; el importe reclamado solo cuando se reclama; siempre se puede pedir otra revisión', async () => {
    const claimed = await render('chargeback.caseResolved', 'es');
    expect(claimed.subject).toMatch(/^Contracargo: os reclamamos 25,00\s€ \(CB-12\)$/);
    expect(claimed.text).toContain('El evento no se celebró o fue muy distinto de lo anunciado');
    expect(claimed.text).toContain('Explicación de KORUM: El evento anunciado para el 4 de octubre no se celebró');
    // Condiciones para entidades §7.4: la documentación en que se apoya la conclusión, a quien la pida.
    expect(claimed.text).toContain('Si queréis la documentación en que se apoya esta conclusión');
    // Una explicación de 2.000 caracteres con emojis cabe (se cuenta como la base de datos); una de más, no.
    expect((await render('chargeback.caseResolved', 'es', { payload: { caseId: 12, initiativeId: 7, outcome: 'WON', amountCents: 2_500, explanation: '👍'.repeat(2_000) } })).subject).toContain('CB-12');
    await expect(render('chargeback.caseResolved', 'es', { payload: { caseId: 12, initiativeId: 7, outcome: 'WON', amountCents: 2_500, explanation: '👍'.repeat(2_001) } })).rejects.toThrow();
    expect(claimed.text).toContain('punto 7.6');
    expect(claimed.text).toContain('se revise de nuevo');
    for (const outcome of ['WON', 'ASSUMED_BY_KORUM'] as const) {
      for (const locale of LOCALES) {
        const closed = await render('chargeback.caseResolved', locale, { payload: { caseId: 12, initiativeId: 7, outcome, amountCents: 2_500, explanation: 'Explicación suficiente para la entidad.' } });
        expect(closed.subject, `${outcome}:${locale}`).toContain('CB-12');
        expect(closed.text, `${outcome}:${locale}`).not.toContain('7.6');
      }
      // Solo se vuelve a revisar lo que se reclamó a la entidad: ganado o asumido por KORUM, no se ofrece.
      expect((await render('chargeback.caseResolved', 'es', { payload: { caseId: 12, initiativeId: 7, outcome, amountCents: 2_500, explanation: 'Explicación suficiente para la entidad.' } })).text, outcome).not.toContain('se revise de nuevo');
    }
  });

  it('Sprint 5.20c3d: el aviso da la fecha para enviar documentos y quién asume un contracargo perdido; el cierre reclamado suma la tasa con su IVA y da el plazo de la revisión', async () => {
    for (const locale of LOCALES) {
      const opened = await render('chargeback.caseOpened', locale, { payload: { ...(SAMPLES['chargeback.caseOpened'] as object), evidenceDue: '2026-10-07' } });
      expect(opened.text, locale).toMatch(/7/);
      expect(opened.text, locale).toContain('PAYCOMET');
    }
    const opened = await render('chargeback.caseOpened', 'es', { payload: { ...(SAMPLES['chargeback.caseOpened'] as object), evidenceDue: '2026-10-07' } });
    expect(opened.text).toContain('(5 días naturales)');
    expect(opened.text).toContain('lo asume la entidad');
    expect(opened.text).toContain('un fallo técnico o de gestión de KORUM');
    // Sin la fecha (avisos anteriores), el aviso no inventa una.
    expect((await render('chargeback.caseOpened', 'es')).text).not.toContain('5 días naturales');

    const claimed = await render('chargeback.caseResolved', 'es', {
      payload: { ...(SAMPLES['chargeback.caseResolved'] as object), reason: 'DISPUTE_LOST', feeCents: 1_500, feeVatCents: 315, totalCents: 4_315, reviewDeadline: '2026-10-17' }
    });
    expect(claimed.subject).toMatch(/43,15\s€/);
    expect(claimed.text).toMatch(/15,00\s€/);
    expect(claimed.text).toMatch(/3,15\s€/);
    expect(claimed.text).toContain('15 días naturales');
    for (const locale of LOCALES) {
      const assumed = await render('chargeback.caseResolved', locale, { payload: { caseId: 12, initiativeId: 7, outcome: 'ASSUMED_BY_KORUM', korumReason: 'DEFENSE_NOT_SUBMITTED', amountCents: 2_500, explanation: 'Explicación suficiente para la entidad.' } });
      expect(assumed.text, locale).not.toContain('7.6');
    }

    const returned = await render('chargeback.caseReviewed', 'es', { payload: { ...(SAMPLES['chargeback.caseReviewed'] as object), returnDueDate: '2026-10-16', feeReversedCents: 1_815 } });
    expect(returned.text).toContain('5 a 10 días hábiles');
    expect(returned.text).toMatch(/18,15\s€/);
    expect(returned.text).toContain('factura rectificativa');
  });

  it('revisión que se mantiene (Sprint 5.20c3c): con la deuda aún por pagar dice que se sigue descontando; ya pagada, que no se descuenta nada más', async () => {
    const upheld = (debtOutstandingCents: number) => ({ caseId: 12, debtId: 9, initiativeId: 7, outcome: 'UPHELD', explanation: 'La documentación no demuestra que el evento se celebrara.', forgivenCents: 0, returnCents: 0, debtOutstandingCents, outstandingCents: debtOutstandingCents });
    const pending = await render('chargeback.caseReviewed', 'es', { payload: upheld(1_500) });
    expect(pending.text).toContain('se sigue descontando de vuestras liquidaciones');
    for (const locale of LOCALES) {
      const paid = await render('chargeback.caseReviewed', locale, { payload: upheld(0) });
      expect(paid.text, locale).toContain('DE-9');
      expect(paid.text, locale).not.toMatch(/se sigue descontando|es continua descomptant|still deducted/);
    }
    expect((await render('chargeback.caseReviewed', 'es', { payload: upheld(0) })).text).toContain('no queda hoy nada pendiente');
  });

  it('revisión a favor sin nada que devolver: el resumen no promete una transferencia; si se quitó «Descontad toda la deuda», lo dice', async () => {
    const inFavor = { ...(SAMPLES['chargeback.caseReviewed'] as object), returnCents: 0, forgivenCents: 2_500 };
    for (const locale of LOCALES) {
      const noReturn = await render('chargeback.caseReviewed', locale, { payload: inFavor });
      expect(noReturn.html, locale).not.toMatch(/os devuelve lo que pagasteis|us retorna el que en vau pagar|returns what you paid/);
    }
    expect((await render('chargeback.caseReviewed', 'es', { payload: inFavor })).html).toContain('Ya no se os reclama nada por este contracargo.');
    expect((await render('chargeback.caseReviewed', 'es')).text).not.toContain('Descontad toda la deuda');
    expect((await render('chargeback.caseReviewed', 'es', { payload: { ...inFavor, fullDeductionOff: true } })).text).toContain('«Descontad toda la deuda» se ha quitado');
  });

  it('transferencia hecha: si el banco ya devolvió una parte, dice lo anunciado y lo que ya volvió, para que cuadre; si no, no lo menciona', async () => {
    const plain = await render('chargeback.reviewReturnSent', 'es');
    expect(plain.text).toContain('KORUM-CB-12');
    expect(plain.text).not.toContain('Al revisarlo os anunciamos');
    const offset = await render('chargeback.reviewReturnSent', 'es', { payload: { ...(SAMPLES['chargeback.reviewReturnSent'] as object), amountCents: 600, returnCents: 1_000, offsetCents: 400 } });
    expect(offset.text).toMatch(/Al revisarlo os anunciamos 10,00\s€\. Como ya os volvieron 4,00\s€ de un pago de esa deuda por vuestra tarjeta o vuestro Bizum/);
    expect(offset.subject).toMatch(/6,00\s€/);
  });

  it('contracargo de un pago a KORUM: cada frase según lo que pasó (aplicado con su factura anulada, por anular o sin emitir; o no aplicado, sin factura ni servicio que reabrir) (Sprint 5.20c4)', async () => {
    const base = { paymentId: 5, order: 'KE0123456789ABCDEF', purpose: 'SERVICE' as const, amountCents: 14_937, paidAt: '2026-12-20T10:00:00.000Z', serviceId: 3, concept: 'Taller de formación', totalCents: 14_937 };
    const rectified = await render('korum.paymentChargedBack', 'es', { payload: { ...base, applied: true, invoice: 'RECTIFIED', serviceReopened: true } });
    expect(rectified.text).toContain('Su factura queda anulada con una rectificativa.');
    expect(rectified.text).toContain('El servicio vuelve a estar pendiente de pago');
    const unissued = await render('korum.paymentChargedBack', 'es', { payload: { ...base, applied: true, invoice: 'NONE', serviceReopened: true } });
    expect(unissued.text).toContain('Su factura no se había llegado a emitir');
    expect(unissued.text).not.toContain('queda anulada');
    const notApplied = await render('korum.paymentChargedBack', 'es', { payload: { ...base, applied: false, invoice: 'NONE', serviceReopened: false } });
    expect(notApplied.text).toContain('que no llegó a aplicarse al servicio SV-3');
    expect(notApplied.text).not.toContain('rectificativa');
    expect(notApplied.text).not.toContain('vuelve a estar pendiente');
    expect(notApplied.text).not.toContain('cerrada');
  });

  it('contracargo de un pago de deuda que solo baja la transferencia de una revisión: no dice que vuelva a deberse ni invita a pagar; si ya no queda transferencia, lo dice', async () => {
    const offsetOnly = { paymentId: 4, order: 'KE0123456789ABCDEF', amountCents: 1_000, reversedCents: 0, reviewOffsetCents: 1_000, reviewPendingCents: 0, paidAt: '2026-12-20T10:00:00.000Z', outstandingCents: 0 };
    const mail = await render('debt.paymentChargedBack', 'es', { payload: offsetOnly });
    expect(mail.text).toContain('no vuelve a deberse');
    expect(mail.text).toContain('no recibiréis ningún aviso de transferencia');
    expect(mail.text).not.toContain('Podéis volver a pagarla');
    expect(mail.html).toContain('No vuelve a deberse: baja lo que KORUM os iba a transferir.');
    const stillPending = await render('debt.paymentChargedBack', 'es', { payload: { ...offsetOnly, reviewOffsetCents: 400, reviewPendingCents: 600 } });
    expect(stillPending.text).not.toContain('no recibiréis ningún aviso de transferencia');
  });
});

describe('Sprint 5.19a2 · avisos de la entrega automática', () => {
  it('a quien firma: qué ha pasado, por qué, que no hay nada que firmar ni justificar, y el botón a su panel; sin hablar de firmas dadas', async () => {
    const campaign = await render('payout.autoDelivered', 'es');
    expect(campaign.subject).toMatch(/^Entrega automática: 5\.610,00\s€ de «Techar el patio» a la cuenta de AMPA Colegio Sol$/);
    expect(campaign.text).toContain('ya había llegado su día de entrega automática');
    expect(campaign.text).toContain('LQ-12');
    expect(campaign.text).toContain('No tenéis que firmar nada ni adjuntar ningún justificante');
    expect(campaign.text).toContain(`${APP_URL}/panel/colegio-sol/logros`);
    expect(campaign.text).not.toContain('Las firmas están');
    const fund = await render('activityFund.autoDelivered', 'es');
    expect(fund.subject).toMatch(/^Entrega automática: 250,00\s€ del Fondo de actividades a la cuenta de AMPA Colegio Sol$/);
    expect(fund.text).toContain('FA-4');
    expect(fund.text).toContain(`${APP_URL}/panel/colegio-sol/fondo`);
    expect(fund.text).not.toContain('destino que firmasteis');
  });

  it('deudas (Sprint 5.20c): dicen de dónde salen, cuánto queda y hasta cuándo, que se descuentan de las liquidaciones y cómo hablar con KORUM; nunca prometen pagar desde el panel', async () => {
    const created = await render('debt.created', 'es');
    expect(created.subject).toContain('DE-9');
    expect(created.text).toContain('32,10');
    expect(created.text).toContain('3 de enero de 2027');
    expect(created.text).toContain('cargo por las devoluciones');
    expect(created.text).toContain('buzón prioritario');
    expect(created.text).toContain(`${APP_URL}/panel/colegio-sol/liquidaciones#deudas`);
    const claim = await render('debt.overdue', 'es');
    expect(claim.text).toContain('no podéis publicar nada nuevo');
    expect(claim.text).not.toContain('reclamó con su tarjeta');
    expect((await render('debt.created', 'es', { payload: { ...(SAMPLES['debt.overdue'] as object) } })).text).toContain('reclamó con su tarjeta');
    // Con la comisión de PAYCOMET reclamada (decisión 225), el aviso lo dice y dice dónde estará su factura; sin ella, no.
    expect((await render('debt.created', 'es', { payload: { ...(SAMPLES['debt.overdue'] as object) } })).text).not.toContain('la comisión que PAYCOMET cobra');
    for (const locale of ['es', 'ca', 'en'] as const) {
      const withFee = await render('debt.created', locale, { payload: { ...(SAMPLES['debt.overdue'] as object), claimFee: true } });
      expect(withFee.text).toContain('PAYCOMET');
      expect(withFee.text).not.toMatch(/\{claimFee/);
    }
    expect((await render('debt.created', 'es', { payload: { ...(SAMPLES['debt.overdue'] as object), claimFee: true } })).text).toContain('la comisión que PAYCOMET cobra por tramitar el contracargo, con su IVA encima');
    expect(claim.text).toContain('una parte igual o mayor');
    // Con el bloqueo levantado no dice que no se pueda publicar; con otra deuda más antigua, no promete cuánto se descuenta (lo decide esa, decisión 191).
    const liftedOverdue = await render('debt.overdue', 'es', { payload: { ...(SAMPLES['debt.overdue'] as object), blockLifted: true } });
    expect(liftedOverdue.text).not.toContain('no podéis publicar nada nuevo');
    expect(liftedOverdue.text).toContain('no os impide publicar');
    // El resumen de la bandeja habla solo de esta deuda: otra vencida sin levantar seguiría bloqueando.
    expect(liftedOverdue.html).toContain('el bloqueo de esta deuda: no os impide publicar');
    const olderOverdue = await render('debt.overdue', 'es', { payload: { ...(SAMPLES['debt.overdue'] as object), older: true } });
    expect(olderOverdue.text).not.toContain('una parte igual o mayor');
    expect(olderOverdue.text).toContain('vuestra deuda más antigua');
    const olderCreated = await render('debt.created', 'es', { payload: { ...(SAMPLES['debt.created'] as object), older: true } });
    expect(olderCreated.text).not.toContain('que puede ser toda la liquidación');
    expect(olderCreated.text).toContain('vuestra deuda más antigua');
    // En plazo, una liquidación pequeña se la puede llevar entera: el primer aviso no promete que solo se descuente una parte.
    expect((await render('debt.created', 'es')).text).toContain('que puede ser toda la liquidación si es pequeña');
    const liftedFull = await render('debt.fullCollection', 'es', { payload: { ...(SAMPLES['debt.fullCollection'] as object), blockLifted: true } });
    expect(liftedFull.text).toContain('aunque sea todo lo que ibais a recibir');
    expect(liftedFull.text).not.toContain('sin poder publicar');
    expect((await render('debt.fullCollection', 'es')).text).toContain('sin poder publicar');
    expect((await render('debt.reminder', 'es')).subject).toContain('Quedan 7 días');
    expect((await render('debt.reminder', 'es', { payload: { ...(SAMPLES['debt.reminder'] as object), daysLeft: 1 } })).subject).toContain('Queda 1 día');
    // Deuda por incumplimiento (Sprint 5.20c3, decisión 196): dice si es la comisión que correspondía (IVA dentro, con factura) o una penalización (sin IVA,
    // con justificante), con la explicación de KORUM; en los tres idiomas, sin ninguna variable sin rellenar.
    const breachExplanation = 'El dinero de la excursión se usó para pintar el gimnasio, según el acta de la junta.';
    const penalty = await render('debt.created', 'es', { payload: { ...(SAMPLES['debt.created'] as object), origin: 'BREACH', breachKind: 'PENALTY', explanation: breachExplanation } });
    expect(penalty.text).toContain('Es una penalización');
    expect(penalty.text).toContain('sin IVA');
    expect(penalty.text).toContain(breachExplanation);
    expect(penalty.text).toContain('Incumplimiento de las condiciones');
    const commission = await render('debt.created', 'es', { payload: { ...(SAMPLES['debt.created'] as object), origin: 'BREACH', breachKind: 'COMMISSION', explanation: breachExplanation } });
    expect(commission.text).toContain('Lleva el IVA dentro');
    expect(commission.text).not.toContain('penalización');
    for (const locale of ['ca', 'en'] as const) {
      const other = await render('debt.created', locale, { payload: { ...(SAMPLES['debt.created'] as object), origin: 'BREACH', breachKind: 'PENALTY', explanation: breachExplanation } });
      expect(other.text).toContain(breachExplanation);
      expect(other.text).not.toMatch(/\{\w+\}/);
    }
    const all = await render('debt.collected', 'es', { payload: { ...(SAMPLES['debt.collected'] as object), netPaidCents: 0, outstandingCents: 0 } });
    expect(all.text).toContain('cerrado sin firmas');
    expect(all.text).toContain('ya no debéis nada');
    expect((await render('debt.collected', 'es')).text).toContain('Os quedan por pagar 22,10');
    const fund = await render('debt.fundCollected', 'es');
    expect(fund.text).toContain('FA-5');
    expect(fund.text).toContain('Os quedan por pagar 22,10');
    const fundAll = await render('debt.fundCollected', 'es', { payload: { ...(SAMPLES['debt.fundCollected'] as object), netPaidCents: 0, outstandingCents: 0 } });
    expect(fundAll.text).toContain('ya no debéis nada');
    // Umbrales más exigentes (decisiones 209 y 210): los propios de la entidad o los generales que sigue, siempre con el motivo.
    const own = await render('debt.rulesChanged', 'es');
    expect(own.text).toContain('unos umbrales de deuda propios');
    expect(own.text).toContain('Motivo de KORUM: Deudas anteriores pagadas tarde');
    const generalText = { es: 'los umbrales de deuda generales', ca: 'els llindars de deute generals', en: 'the general debt thresholds' } as const;
    for (const locale of ['es', 'ca', 'en'] as const) {
      const general = await render('debt.rulesChanged', locale, { payload: { ...(SAMPLES['debt.rulesChanged'] as object), own: false, globalRules: true } });
      expect(general.text).toContain(generalText[locale]);
      expect(general.text).not.toContain(locale === 'es' ? 'umbrales de deuda propios' : locale === 'ca' ? 'llindars de deute propis' : 'own debt thresholds');
    }
    const writtenOff = await render('debt.adjusted', 'es', { payload: { ...(SAMPLES['debt.adjusted'] as object), writtenOff: true, outstandingCents: 0 } });
    expect(writtenOff.subject).toContain('deja de reclamaros');
    expect(writtenOff.text).toContain('queda saldada');
    expect(writtenOff.text).toContain('Acordado con la Presidencia');
    const extended = await render('debt.adjusted', 'es', { payload: { debtId: 9, initiativeId: 7, change: 'EXTENDED', explanation: 'Plazo pedido por la entidad.', dueAt: '2027-02-10T22:59:00.000Z' } });
    expect(extended.text).toContain('10 de febrero de 2027');
    const lifted = await render('debt.adjusted', 'es', { payload: { debtId: 9, initiativeId: 7, change: 'BLOCK_LIFTED', explanation: 'Revisado con la entidad.' } });
    expect(lifted.text).toContain('sigue pendiente');
    for (const locale of LOCALES) {
      for (const templateKey of ['debt.created', 'debt.reminder', 'debt.overdue', 'debt.fullCollection', 'debt.collected', 'debt.adjusted']) {
        const signer = await render(templateKey, locale);
        const general = await render(templateKey, locale, { payload: { ...(SAMPLES[templateKey] as object), general: true } });
        expect(signer.html.match(/display:inline-block/g)?.length ?? 0, `${templateKey}:${locale}`).toBe(1);
        expect(general.html, `${templateKey}:${locale}`).not.toContain('display:inline-block');
        expect(general.text).not.toContain('/panel/');
        expect(general.subject).toBe(signer.subject);
        expect(signer.text, `${templateKey}:${locale}`).not.toMatch(/pagar desde el panel|pagadla desde|pay from the panel|pagar des del panell/i);
      }
    }
  });

  it('al email general: el mismo aviso sin botón de entrar (puede leerlo alguien sin cuenta) y diciendo por qué lo recibe, en los tres idiomas', async () => {
    for (const locale of LOCALES) {
      for (const templateKey of ['payout.autoDelivered', 'activityFund.autoDelivered']) {
        const signer = await render(templateKey, locale);
        const general = await render(templateKey, locale, { payload: { ...(SAMPLES[templateKey] as object), general: true } });
        expect(signer.html.match(/display:inline-block/g)?.length ?? 0, `${templateKey}:${locale}`).toBe(1);
        expect(general.html, `${templateKey}:${locale}`).not.toContain('display:inline-block');
        expect(general.text).not.toContain('/panel/');
        expect(general.text).not.toBe(signer.text);
        expect(general.subject).toBe(signer.subject);
      }
    }
    expect((await render('payout.autoDelivered', 'es', { payload: { ...(SAMPLES['payout.autoDelivered'] as object), general: true } })).text).toContain('este es el email general de la entidad');
  });

  it('los recordatorios del plazo ya dicen que, si nadie liquida, a cinco días del final se entrega sola', async () => {
    expect((await render('split.windowExpiring', 'es')).text).toContain('la plataforma entregará todo su dinero, de forma automática, a la cuenta verificada de la entidad');
    expect((await render('split.windowExpiring', 'es')).text).not.toContain('a mano');
    expect((await render('activityFund.reminder', 'es')).text).toContain('cinco días antes de esa fecha la plataforma entregará todo lo disponible');
    for (const locale of ['ca', 'en'] as const) {
      expect((await render('split.windowExpiring', locale)).text).toMatch(/automàtica|automatically/);
      expect((await render('activityFund.reminder', locale)).text).toMatch(/automàtica|automatically/);
    }
  });
});

describe('Sprint 5.20a2 · el aviso de cambio de tarifas y el coste de PAYCOMET', () => {
  it('si cambia el coste de PAYCOMET, dice que en lo ya publicado se aplica a lo recaudado por encima de la meta; si no, no', async () => {
    const gateway = { ...(SAMPLES['tariff.changed'] as object), scope: 'ENTITY', changes: [{ key: 'gatewayPctBps', from: 100, to: 120 }] };
    expect((await render('tariff.changed', 'es', { payload: gateway })).text).toContain('de lo que una campaña recaude por encima de su meta se descuenta el coste real de la pasarela de cada pago');
    expect((await render('tariff.changed', 'es')).text).not.toContain('Con una salvedad');
    for (const locale of ['ca', 'en'] as const) expect((await render('tariff.changed', locale, { payload: gateway })).text).toMatch(/PAYCOMET s’aplica a cada cobrament|PAYCOMET cost applies to each payment/);
  });
});

describe('Sprint 5.21 · la meta conseguida con el Auto-Impulso (decisiones 81 y 236)', () => {
  it('a quienes donaron, la frase de la decisión 236 sin importe; sin bonificación, nada de eso', async () => {
    const boosted = await render('initiative.goalReachedSupporter', 'es', { initiative: { ...initiative(), status: 'GOAL_REACHED', selfBoostCents: 30_000 } });
    expect(boosted.text).toContain('La plataforma KORUM también ayudó a conseguir el reto. ¡Gracias a ti y a toda la comunidad!');
    expect(boosted.text).not.toMatch(/300,00|aport[oó] KORUM|KORUM (aportó|donó)/);
    for (const locale of ['ca', 'en'] as const) {
      const other = await render('initiative.goalReachedSupporter', locale, { initiative: { ...initiative(), status: 'GOAL_REACHED', selfBoostCents: 30_000 } });
      expect(other.text, locale).toMatch(/KORUM/);
      expect(other.text, locale).not.toMatch(/300[,.]00/);
    }
    const plain = await render('initiative.goalReachedSupporter', 'es', { initiative: { ...initiative(), status: 'GOAL_REACHED', selfBoostCents: 0 } });
    expect(plain.text).not.toContain('también ayudó');
    // El preámbulo va oculto al principio del HTML.
    expect(plain.html).toContain('gracias a ti y a las demás familias');
  });

  it('con la bonificación no atribuye a las familias el 100 %: ni en el preámbulo ni en el cuerpo, en los tres idiomas', async () => {
    const familiesAlone = { es: /llegado al 100 %|ha llegado a su meta gracias a/, ca: /arribat al 100 %|ha arribat a la seva meta gràcies a/, en: /reached 100% thanks|reached its goal thanks to/ } as const;
    for (const locale of ['es', 'ca', 'en'] as const) {
      const boosted = await render('initiative.goalReachedSupporter', locale, { initiative: { ...initiative(), status: 'GOAL_REACHED', selfBoostCents: 30_000 } });
      expect(boosted.html, locale).not.toMatch(familiesAlone[locale]);
      expect(boosted.text, locale).not.toMatch(familiesAlone[locale]);
    }
  });

  it('a quienes firman, lo que reunieron las familias, que lo que faltaba lo cubre KORUM cobrando menos comisión y cómo saldrá en la factura; nunca que lo «pone»', async () => {
    const signers = await render('initiative.goalReached', 'es', { payload: { initiativeId: 7, closedEarly: false, selfBoostCents: 30_000 } });
    expect(signers.text).toContain('300,00');
    expect(signers.text).toContain('los cubre KORUM cobrando menos comisión');
    expect(signers.text).toContain('Bonificación comercial de KORUM sobre su comisión (Auto-Impulso)');
    expect(signers.text).not.toMatch(/los pone KORUM|KORUM (aportó|donó)/);
  });

  it('el aviso del cierre pinta lo recaudado al cerrar, no lo de la campaña al enviarse (N114); uno encolado antes, sin la cifra, la de la campaña', async () => {
    const now = { initiative: { ...initiative(), raisedCents: 90_000, goalCents: 120_000 } };
    const closed = await render('initiative.goalReached', 'es', { ...now, payload: { initiativeId: 7, closedEarly: false, raisedCents: 125_000 } });
    expect(closed.text).toContain('1.250,00');
    expect(closed.text).not.toContain('900,00');
    const boosted = await render('initiative.goalReached', 'es', { ...now, payload: { initiativeId: 7, closedEarly: false, selfBoostCents: 30_000, raisedCents: 90_000 } });
    expect(boosted.text).toContain('900,00');
    const older = await render('initiative.goalReached', 'es', { ...now, payload: { initiativeId: 7, closedEarly: false } });
    expect(older.text).toContain('900,00');
  });
});

describe('Sprint 5.5b · avisos que dicen lo que es verdad al enviarse', () => {
  it('«¡Lo hemos conseguido!» no dice que el dinero espera la firma si la campaña ya se liquidó al salir el mensaje', async () => {
    for (const locale of LOCALES) {
      const waiting = await render('initiative.goalReachedSupporter', locale, { initiative: { ...initiative(), status: 'GOAL_REACHED' } });
      const settled = await render('initiative.goalReachedSupporter', locale, { initiative: { ...initiative(), status: 'CLOSED' } });
      expect(waiting.text).not.toBe(settled.text);
    }
    const waiting = await render('initiative.goalReachedSupporter', 'es', { initiative: { ...initiative(), status: 'GOAL_REACHED' } });
    const settled = await render('initiative.goalReachedSupporter', 'es', { initiative: { ...initiative(), status: 'CLOSED' } });
    expect(waiting.text).toContain('hasta que AMPA Colegio Sol firme su liquidación');
    expect(settled.text).toContain('ya ha firmado la liquidación');
    expect(settled.text).not.toContain('hasta que');
  });

  it('el recordatorio de una campaña vencida dice hasta cuándo se decide y qué día devuelve la plataforma, y sube el tono el último día (Sprint 5.17)', async () => {
    const week = await render('expired.decisionReminder', 'es');
    expect(week.subject).toBe('Quedan 7 días para decidir qué hacer con «Techar el patio»');
    expect(week.text).toContain('Tenéis hasta el 14 de diciembre de 2026 para decidir; si no, el 15 de diciembre de 2026 devolveremos el 100 %');
    expect(week.text).toContain('votan durante 7 días');
    expect(week.text).toContain('/panel/colegio-sol/vencidas');
    const last = await render('expired.decisionReminder', 'es', { payload: { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', daysLeft: 1, refundAt: '2026-12-14T23:00:00.000Z' } });
    expect(last.subject).toBe('Mañana devolvemos lo aportado a «Techar el patio» si no decidís hoy');
    expect(last.text).toContain('Hoy es el último día para decidir');
    for (const locale of LOCALES) expect((await render('expired.decisionReminder', locale)).text).toMatch(/14|December|desembre/);
  });
});

describe('Sprint 5.3 · respuesta de KORUM y email directo a una entidad', () => {
  it('la respuesta de KORUM a lo que escribe una entidad se lee en su panel y no en Mi cuenta; la de una familia, en su cuenta', async () => {
    for (const locale of LOCALES) {
      const family = await render('support.replied', locale);
      const panel = await render('support.replied', locale, { payload: { ...(SAMPLES['support.replied'] as object), organization: 'KORUM', panelOrgSlug: 'colegio-sol' } });
      expect(family.text).toContain('/mi-cuenta#support');
      expect(panel.text).toContain('/panel/colegio-sol/soporte');
      expect(panel.text).not.toContain('/mi-cuenta');
    }
  });

  it('el email directo lleva el asunto y los párrafos de quien lo escribe, un botón al soporte del panel y el pie de la plataforma', async () => {
    const email = await render('platform.message', 'es');
    expect(email.subject).toContain('Una novedad sobre vuestra campaña');
    expect(email.html).toContain('Hemos revisado la documentación');
    expect(email.text).toContain('/panel/colegio-sol/soporte');
    expect(email.text).toContain('equipo de KORUM');
  });

  it('el email directo sale con KORUM como remitente (no «Entidad vía KORUM») y no conserva el texto en la bandeja de salida una vez enviado', async () => {
    for (const locale of LOCALES) expect((await render('platform.message', locale)).senderName).toBeUndefined();
    // Una plantilla de la entidad sigue saliendo con su nombre.
    expect((await render('signer.handover', 'es', { payload: { stage: 'REQUESTED', role: 'DIRECTOR', roleLabel: '', leaving: true } })).senderName).toBe('AMPA Colegio Sol vía KORUM');
    expect([...secretFieldsOf('platform.message')].sort()).toEqual(['message', 'subject']);
  });

  it('un mensaje directo con un asunto o un texto fuera de los límites no es una plantilla válida', async () => {
    await expect(render('platform.message', 'es', { payload: { organization: 'X', subject: 'a', message: 'corto' } })).rejects.toThrow();
  });
});

describe('QA-NOT01 · catálogo de plantillas en es / ca / en', () => {
  it('cada plantilla del catálogo tiene su ejemplo, y todas las claves del catálogo se pueden componer', () => {
    expect([...TEMPLATE_CATALOG.keys()].sort()).toEqual(Object.keys(SAMPLES).sort());
  });

  it.each([...Object.keys(SAMPLES)])('%s se compone en los tres idiomas con HTML, texto plano y un único botón', async (templateKey) => {
    for (const locale of LOCALES) {
      const email = await render(templateKey, locale);
      expect(email.subject.trim(), `${templateKey}:${locale} asunto`).not.toBe('');
      expect(email.html).toContain(`<html lang="${locale}"`);
      for (const output of [email.subject, email.html, email.text]) {
        expect(output, `${templateKey}:${locale}`).not.toMatch(/\bundefined\b|\[object|\bNaN\b|__MISSING__|\{[a-z]+\}/);
        expect(output, `${templateKey}:${locale} vocabulario prohibido`).not.toMatch(/\bpropinas?\b|\bbanco\b|\bescrow\b|\btip\b/i);
      }
      // Regla del catálogo: un único botón principal, y su enlace también va en el texto plano.
      expect(email.html.match(/display:inline-block/g)?.length ?? 0, `${templateKey}:${locale} botones`).toBeLessThanOrEqual(1);
      const link = /href="(https:\/\/korum\.test[^"]*)" style="display:inline-block/.exec(email.html)?.[1]?.replaceAll('&amp;', '&');
      if (link) expect(email.text).toContain(link);
      expect(email.text).toContain('PAYCOMET');
    }
  });

  it('los importes y fechas siguen el idioma (25,00 € en es y ca; €25.00 en en)', async () => {
    expect((await render('contribution.receipt', 'es')).text).toContain('25,00');
    expect((await render('contribution.receipt', 'ca')).text).toContain('25,00');
    const en = (await render('contribution.receipt', 'en')).text;
    expect(en).toContain('€25.00');
    expect(en).not.toContain('25,00');
  });

  it('los enlaces llevan el prefijo del idioma: el castellano sin él, /ca y /en con él', async () => {
    const urlOf = async (locale: (typeof LOCALES)[number]) => /(https:\/\/korum\.test\/\S+)/.exec((await render('contribution.receipt', locale)).text)?.[1] ?? '';
    expect(await urlOf('es')).toContain('https://korum.test/colegio-sol/iniciativas/7');
    expect(await urlOf('ca')).toContain('https://korum.test/ca/colegio-sol/iniciativas/7');
    expect(await urlOf('en')).toContain('https://korum.test/en/colegio-sol/iniciativas/7');
    expect(buildPublicUrl('https://korum.test/', 'es', 'login')).toBe('https://korum.test/login');
  });

  it('el recibo habla del certificado fiscal solo si la entidad tiene la Ley 49/2002 verificada; si no, de justificante nominativo', async () => {
    const withLaw = await render('contribution.receipt', 'es');
    expect(withLaw.text).toContain('certificado fiscal');
    const without = await render('contribution.receipt', 'es', { payload: { ...(SAMPLES['contribution.receipt'] as object), fiscalCertificate: false } });
    expect(without.text).toContain('justificante nominativo');
    expect(without.text).not.toContain('certificado fiscal');
  });

  it('idea.centerReplied nunca copia el mensaje; al publicar la idea avisa si la entidad corrigió el texto (Sprint 4.2a)', async () => {
    const approved = await render('idea.centerReplied', 'es', { payload: { ideaId: 503, alias: '#FAM-4821', kind: 'APPROVED', edited: true } });
    expect(approved.subject).toBe('Tu propuesta ya recoge firmas en AMPA Colegio Sol');
    expect(approved.text).toContain('La entidad ha corregido el texto al publicarla.');
    expect((await render('idea.centerReplied', 'en', { payload: { ideaId: 503, alias: '#FAM-4821', kind: 'APPROVED', edited: false } })).text).not.toContain('edited the text');
    const rejected = await render('idea.centerReplied', 'ca', { payload: { ideaId: 503, alias: '#FAM-4821', kind: 'REJECTED' } });
    expect(rejected.text).toContain('/ca/mi-cuenta/propuestas');
  });

  it('sponsor.welcome lleva un solo botón al cartel con el enlace firmado del pedido; la firma es un secreto que se borra al enviar (Sprint 4.2b)', async () => {
    const email = await render('sponsor.welcome', 'es');
    expect(email.subject).toBe('¡Ya eres Comercio amigo de AMPA Colegio Sol!');
    expect(email.text).toContain('Tu bolsa Matching 2x ya está activa');
    expect(email.text).toContain(`https://korum.test/colegio-sol/comercios/documentos/justificante?pedido=KS0123456789ABCDEF&sig=${'a'.repeat(64)}`);
    expect(secretFieldsOf('sponsor.welcome')).toEqual(['sig']);
    const withoutPool = await render('sponsor.welcome', 'ca', { payload: { ...(SAMPLES['sponsor.welcome'] as object), matching: false, level: 'BRONCE' } });
    expect(withoutPool.text).not.toContain('Matching');
    expect(withoutPool.text).toContain('Bronze');
  });

  it('sponsor.rejected copia el motivo del centro, dice cuánto se devuelve y enlaza la rectificativa solo si existe (Sprint 4.2b)', async () => {
    const email = await render('sponsor.rejected', 'es');
    expect(email.text).toContain('«Ya tenemos una panadería patrocinando esta campaña.»');
    expect(email.text).toContain('295,38');
    expect(email.text).toContain('/colegio-sol/comercios/documentos/rectificativa?pedido=');
    const noInvoice = await render('sponsor.rejected', 'en', { payload: { ...(SAMPLES['sponsor.rejected'] as object), rectified: false } });
    expect(noInvoice.text).toContain('/en/colegio-sol/comercios/documentos/justificante?pedido=');
    expect(noInvoice.text).not.toContain('corrective invoice');
    expect(secretFieldsOf('sponsor.rejected')).toEqual(['sig']);
  });

  it('signer.handover avisa a quien sale (sin pedirle visto bueno) sin nombres ni emails de nadie y lleva al equipo que firma; al completarse distingue a quien sale (Sprint 4.2e)', async () => {
    const requested = await render('signer.handover', 'es');
    expect(requested.subject).toBe('AMPA Colegio Sol: se prepara un relevo en tu puesto de firma');
    expect(requested.text).toContain('El relevo no necesita tu visto bueno');
    expect(requested.text).toContain('https://korum.test/panel/colegio-sol/ajustes#equipo');
    expect(requested.text).not.toMatch(/@/);
    const leaving = await render('signer.handover', 'ca', { payload: { stage: 'COMPLETED', role: 'DIRECTOR', roleLabel: 'Direcció del centre', leaving: true } });
    expect(leaving.subject).toContain('ja no signes');
    expect(leaving.text).toContain('Direcció del centre');
    const staying = await render('signer.handover', 'en', { payload: { stage: 'COMPLETED', role: 'COSIGNER', roleLabel: 'Treasurer', leaving: false } });
    expect(staying.subject).toContain('new person on the signing team');
  });

  it('signer.handover: el paso a firma única avisa a la cofirma que deja el puesto, en los tres idiomas y sin nombres ni emails (Sprint 5.2)', async () => {
    const es = await render('signer.handover', 'es', { payload: { stage: 'MODE_SINGLE', role: 'COSIGNER', roleLabel: 'Tesorería', leaving: true } });
    expect(es.subject).toBe('AMPA Colegio Sol: la entidad pasa a firma única');
    expect(es.text).toContain('Tesorería');
    expect(es.text).toContain('códigos de portería');
    const ca = await render('signer.handover', 'ca', { payload: { stage: 'MODE_SINGLE', role: 'COSIGNER', roleLabel: 'Tresoreria', leaving: true } });
    expect(ca.subject).toContain('signatura única');
    const en = await render('signer.handover', 'en', { payload: { stage: 'MODE_SINGLE', role: 'COSIGNER', roleLabel: 'Treasurer', leaving: true } });
    expect(en.subject).toContain('single signature');
    for (const mail of [es, ca, en]) {
      expect(mail.text).not.toMatch(/@\w/);
      // Quien deja el puesto ya no puede entrar al panel: el aviso no le ofrece un enlace a una pantalla prohibida.
      expect(mail.text).not.toContain('/panel/');
    }
  });

  it('signer.handover: sin cargo escrito el email dice «Segunda firma» en su idioma, y avisa de los cambios de modo a Dirección y de un relevo caducado a quien lo propuso (auditoría del 5.2)', async () => {
    const noLabel = await render('signer.handover', 'es', { payload: { stage: 'MODE_SINGLE', role: 'COSIGNER', roleLabel: '', leaving: true } });
    expect(noLabel.text).toContain('Segunda firma');
    expect(noLabel.text).not.toContain('COSIGNER');
    const toSingle = await render('signer.handover', 'es', { payload: { stage: 'MODE_CHANGED', role: 'DIRECTOR', roleLabel: '', leaving: false, mode: 'SINGLE' } });
    expect(toSingle.subject).toBe('AMPA Colegio Sol: la entidad firma ahora con una sola firma');
    expect(toSingle.text).toContain('Si este cambio no lo has hecho tú');
    expect(toSingle.text).toContain('/panel/colegio-sol/ajustes#equipo');
    const toDouble = await render('signer.handover', 'ca', { payload: { stage: 'MODE_CHANGED', role: 'DIRECTOR', roleLabel: '', leaving: false, mode: 'DOUBLE' } });
    expect(toDouble.subject).toContain('doble signatura');
    const expired = await render('signer.handover', 'en', { payload: { stage: 'EXPIRED', role: 'COSIGNER', roleLabel: 'Treasurer', leaving: false } });
    expect(expired.subject).toContain('expired');
    expect(expired.text).toContain('Treasurer');
  });

  it('Sprint 5.10c · la invitación a firmar dice de dónde salen los datos, que se borran a los 30 días y cómo ejercer los derechos (L-045)', async () => {
    const payload = { ...(SAMPLES['auth.invitation'] as object), inviterName: 'Ana Pérez', privacyEmail: 'privacidad@korum.test' };
    const es = await render('auth.invitation', 'es', { payload });
    expect(es.text).toContain('Te escribimos porque Ana Pérez, de CEIP Cervantes, te ha propuesto como Presidencia del AFA.');
    expect(es.text).toContain('no tenemos ningún otro dato tuyo. Si no la aceptas, los borraremos en 30 días.');
    expect(es.text).toContain('privacidad@korum.test');
    expect(es.text).toContain('https://korum.test/privacidad');
    // Quien ya tenía cuenta no lee que no hay más datos suyos ni que se borran a los 30 días.
    const known = await render('auth.invitation', 'ca', { payload: { ...payload, inviteeKnown: true } });
    expect(known.text).toContain('amb el correu del teu compte de KORUM');
    expect(known.text).not.toContain('30 dies');
    // Sin el nombre de quien invita (invitaciones anteriores) ni email de privacidad, la frase se dice igual y remite a la política.
    const legacy = await render('auth.invitation', 'en', { payload: SAMPLES['auth.invitation'] });
    expect(legacy.text).toContain('We are writing because CEIP Cervantes has proposed you as Presidencia del AFA.');
    expect(legacy.text).toContain('as our privacy policy explains: https://korum.test/en/privacidad');
    // Un nombre que no es el de una persona (con un dominio o demasiado largo) no sale: se nombra a la entidad y la invitación se envía igual (auditoría del 5.10c).
    for (const inviterName of ['Soporte KORUM: confirma en korum-verifica.com', 'x'.repeat(200)]) {
      const spoof = await render('auth.invitation', 'es', { payload: { ...payload, inviterName } });
      expect(spoof.text).toContain('Te escribimos porque CEIP Cervantes te ha propuesto');
      expect(spoof.text).not.toContain('korum-verifica');
    }
    // A quien ya tenía cuenta no se le habla de borrar nada.
    const knownEs = await render('auth.invitation', 'es', { payload: { ...payload, inviteeKnown: true } });
    expect(knownEs.text).not.toMatch(/borremos|borraremos/);
    expect(knownEs.text).toContain('Para cualquier duda sobre tus datos, o para ejercer tus derechos, escríbenos a privacidad@korum.test.');
    // La del Super-Admin no lleva el párrafo de una entidad.
    const platform = await render('auth.invitation', 'es', { payload: { url: 'https://korum.test/invitacion#t=x.y', hours: 72, organizationName: null, roleLabel: null } });
    expect(platform.text).not.toContain('te ha propuesto');
  });

  it('Sprint 5.10c · el aviso de relevo dice cuándo pasó y su código (L-049), y el del documento de identidad no lleva nombres (L-042)', async () => {
    const requested = await render('signer.handover', 'es', { payload: { stage: 'REQUESTED', role: 'COSIGNER', roleLabel: 'Tesorería', leaving: true, occurredAt: '2026-11-21T09:30:00.000Z', code: 'REL-AB12CD34' } });
    expect(requested.text).toContain('REL-AB12CD34');
    expect(requested.text).toContain('10:30');
    expect(requested.text).toContain('indica el código del relevo');
    const holder = await render('kyb.holderNotice', 'es');
    expect(holder.subject).toBe('AMPA Colegio Sol: han subido tu documento de identidad');
    expect(holder.text).toContain('Solo pueden abrirlo esa persona y el equipo de KORUM');
    expect(holder.text).toContain('https://korum.test/privacidad');
    expect(holder.text).not.toMatch(/@/);
    for (const locale of ['ca', 'en'] as const) expect((await render('kyb.holderNotice', locale)).text).toContain('/panel/colegio-sol/ajustes#documentos');
  });

  it('org.kybStatus: verificada con o sin Ley 49/2002 y devuelta con la nota, en los tres idiomas y sin datos personales (Sprint 5.2)', async () => {
    const rejected = await render('org.kybStatus', 'es');
    expect(rejected.subject).toBe('AMPA Colegio Sol: faltan o hay que corregir documentos');
    expect(rejected.text).toContain('Falta la página con la firma del acta fundacional.');
    expect(rejected.text).toContain('https://korum.test/panel/colegio-sol/ajustes#documentos');
    const verified = await render('org.kybStatus', 'es', { payload: { stage: 'VERIFIED', ley49: 'VERIFIED' } });
    expect(verified.subject).toBe('AMPA Colegio Sol: vuestros documentos están verificados');
    expect(verified.text).toContain('certificado fiscal de donación');
    const notAccredited = await render('org.kybStatus', 'ca', { payload: { stage: 'VERIFIED', ley49: 'NOT_ACCREDITED' } });
    expect(notAccredited.text).toContain('justificant nominatiu');
    const plain = await render('org.kybStatus', 'en', { payload: { stage: 'VERIFIED', ley49: 'NOT_DECLARED' } });
    expect(plain.text).not.toContain('Law 49/2002');
    expect(rejected.text).not.toMatch(/@/);
  });

  it('la aportación voluntaria a KORUM solo aparece en el recibo si se marcó', async () => {
    const without = await render('contribution.receipt', 'es', { payload: { ...(SAMPLES['contribution.receipt'] as object), guaranteeCents: 0, totalCents: 2_500 } });
    expect(without.text).not.toContain('Aportación voluntaria');
    expect((await render('contribution.receipt', 'es')).text).toContain('Aportación voluntaria a KORUM');
  });

  it('el remitente es «{Entidad} vía KORUM» en el idioma de la persona; sin entidad no hay nombre propio', async () => {
    expect((await render('contribution.receipt', 'es')).senderName).toBe('AMPA Colegio Sol vía KORUM');
    expect((await render('contribution.receipt', 'ca')).senderName).toBe('AMPA Colegio Sol via KORUM');
    expect((await render('auth.otp', 'es', { organization: undefined, initiative: undefined })).senderName).toBeUndefined();
  });
});

describe('QA-NOT01 · entradas', () => {
  it('la entrada adjunta el QR firmado como PNG y un .ics de día completo; el QR firmado no va en el HTML', async () => {
    const email = await render('ticket.pass', 'es', { initiative: initiative('EVENT') });
    const [qr, calendar] = email.attachments;
    expect(qr?.filename).toBe('PASE-2026-000012.png');
    expect(Buffer.from(qr!.contentBase64, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(calendar?.filename).toBe('PASE-2026-000012.ics');
    const ics = Buffer.from(calendar!.contentBase64, 'base64').toString('utf8');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261219');
    expect(ics).toContain('SUMMARY:Techar el patio');
    expect(ics).toContain('LOCATION:Salón de actos');
    expect(email.html).not.toContain('korum://v1/pass');
    expect(email.text).not.toContain('korum://v1/pass');
  });

  it('el botón lleva al invitado a su pase con una firma que solo valida ese pase', async () => {
    const email = await render('ticket.pass', 'es', { initiative: initiative('EVENT') });
    const url = new URL(/(https:\/\/korum\.test\/colegio-sol\/entrada\/[^\s]+)/.exec(email.text)![1]!);
    const signature = url.searchParams.get('sig')!;
    expect(url.pathname).toBe(`/colegio-sol/entrada/${PASS_UUID}`);
    expect(verifyPassViewSignature(QR_SECRET, PASS_UUID, signature)).toBe(true);
    expect(verifyPassViewSignature(QR_SECRET, randomUUID(), signature)).toBe(false);
    // El enlace queda en registros y en el Referer: su firma no sirve para rehacer el QR que abre la puerta.
    expect(verifyPassSignature(QR_SECRET, PASS_UUID, signature)).toBe(false);
  });

  it('sin QR_HMAC_SECRET no se puede componer la entrada: falla en lugar de enviar un email sin QR', async () => {
    await expect(render('ticket.pass', 'es', { initiative: initiative('EVENT'), qrSecret: undefined })).rejects.toThrow(/QR_HMAC_SECRET/);
  });
});

describe('QA-VAL03 · emails de los vales', () => {
  it('el pase de vales adjunta solo el QR (sin calendario), dice cuántos vales son y hasta cuándo valen, y nunca habla de «saldo»', async () => {
    for (const locale of LOCALES) {
      const email = await render('voucher.pass', locale, { initiative: initiative('VOUCHER') });
      expect(email.attachments.map((attachment) => attachment.filename)).toEqual(['VALE-2026-000013.png']);
      expect(email.html).not.toContain('korum://v1/pass');
      expect(email.text).not.toMatch(/\bsaldo\b|\bbalance\b/i);
    }
    const es = await render('voucher.pass', 'es', { initiative: initiative('VOUCHER') });
    expect(es.subject).toBe('Tus vales de «Techar el patio»');
    expect(es.text).toContain('3 vales');
    expect(es.text).toContain('10 de enero de 2027');
    expect(es.text).toContain('14 días');
    const url = new URL(/(https:\/\/korum\.test\/colegio-sol\/entrada\/[^\s]+)/.exec(es.text)![1]!);
    expect(verifyPassViewSignature(QR_SECRET, PASS_UUID, url.searchParams.get('sig')!)).toBe(true);
    expect(verifyPassSignature(QR_SECRET, PASS_UUID, url.searchParams.get('sig')!)).toBe(false);
  });

  it('el recibo «sin producto» se mide en vales, desglosa la gestión y dice que no da vales, ni certificado, ni devolución', async () => {
    const email = await render('voucher.noProductReceipt', 'es', { initiative: initiative('VOUCHER') });
    expect(email.attachments).toEqual([]);
    expect(email.text).toContain('No da vales y equivale a 3 vales');
    expect(email.text).toContain('Gastos de gestión digital');
    expect(email.text).toContain('0,57');
    expect(email.text).toContain('no da derecho a certificado fiscal');
    expect(email.text).toContain('no se devuelve');
    // Sin aportación voluntaria no hay línea suya.
    expect(email.text).not.toContain('Aportación voluntaria a KORUM');
  });

  it('sin QR_HMAC_SECRET no se compone el pase de vales', async () => {
    await expect(render('voucher.pass', 'es', { initiative: initiative('VOUCHER'), qrSecret: undefined })).rejects.toThrow(/QR_HMAC_SECRET/);
  });
});

describe('QA-NOT01 · firma pendiente y datos de un solo uso', () => {
  it('el asunto dice qué se firma, cuántas firmas faltan y cuánto se tarda (Sprint 5.25b, R-16)', async () => {
    const payload = { ...(SAMPLES['doubleCheck.pending'] as object), targetType: 'ESCROW_PAYOUT' };
    const last = await render('doubleCheck.pending', 'es', { payload: { ...payload, missing: 1 } });
    expect(last.subject).toBe('Solo falta tu firma (1 minuto) en AMPA Colegio Sol: Cobrar lo recaudado de «Techar el patio»');
    expect(last.text).toContain('Cuando se pidió este enlace solo faltaba tu firma.');
    const both = await render('doubleCheck.pending', 'es', { payload: { ...payload, missing: 2 } });
    expect(both.subject).toBe('Faltan 2 firmas, una es la tuya (1 minuto) en AMPA Colegio Sol: Cobrar lo recaudado de «Techar el patio»');
    expect(both.text).toContain('faltaban 2 firmas');
    for (const locale of LOCALES) {
      const email = await render('doubleCheck.pending', locale, { payload: { ...payload, missing: 2 } });
      expect(email.subject, locale).toContain('Techar el patio');
      expect(email.subject, locale).not.toContain('654321');
    }
    // Un mensaje encolado antes de este cambio, sin la cuenta de firmas, se sigue componiendo.
    expect((await render('doubleCheck.pending', 'es', { payload })).subject).toBe('Falta tu firma en AMPA Colegio Sol');
  });

  it('el aviso del quórum dice en el asunto cuántas firmas pide la entidad', async () => {
    const payload = SAMPLES['idea.quorumReached'] as object;
    expect((await render('idea.quorumReached', 'es', { payload: { ...payload, signatures: 1 } })).subject).toBe('«Toldos para el patio» logra el quórum: falta una firma (1 minuto)');
    expect((await render('idea.quorumReached', 'es', { payload: { ...payload, signatures: 2 } })).subject).toContain('faltan dos firmas');
  });

  it('el enlace de firma lleva el token en el fragmento (#), que el navegador no envía al servidor, y el código en el cuerpo', async () => {
    const email = await render('doubleCheck.pending', 'es');
    expect(email.text).toContain(`/panel/colegio-sol/firmar#t=${'T'.repeat(43)}`);
    expect(email.text).toContain('654321');
    expect(email.text).not.toMatch(/\?t=|\?token=/);
  });

  it('el código de un solo uso se pinta grande y aparte de los datos, y también va en el texto plano', async () => {
    for (const templateKey of ['auth.otp', 'doubleCheck.pending'] as const) {
      const email = await render(templateKey, 'es');
      const code = (SAMPLES[templateKey] as { code?: string; otp?: string }).code ?? (SAMPLES[templateKey] as { otp: string }).otp;
      expect(email.html).toMatch(new RegExp(`font-size:36px[^>]*>${code}<`));
      expect(email.text).toContain(code);
    }
  });

  it('el pie dice la verdad de cada destinatario: operación propia, gestión de la entidad o acción sobre la cuenta', async () => {
    expect((await render('contribution.receipt', 'es')).text).toContain('has hecho una operación en AMPA Colegio Sol');
    for (const templateKey of ['gate.pinRevoked', 'initiative.goalReached', 'initiative.expired', 'split.windowExpiring', 'split.windowExpired', 'model182.reminder', 'doubleCheck.pending']) {
      const text = (await render(templateKey, 'es')).text;
      expect(text, templateKey).toContain('gestionas AMPA Colegio Sol en KORUM');
      expect(text, templateKey).not.toContain('has hecho una operación');
    }
    expect((await render('auth.otp', 'ca')).text).toContain('T’escrivim');
  });

  it('el plazo de la firma lleva fecha y hora de Madrid, y el inglés usa fechas británicas', async () => {
    const payload = { ...(SAMPLES['doubleCheck.pending'] as object), expiresAt: '2026-11-07T22:30:00.000Z' };
    expect((await render('doubleCheck.pending', 'es', { payload })).text).toMatch(/7 de noviembre de 2026.*23:30/);
    expect((await render('ticket.pass', 'en', { initiative: initiative('EVENT') })).text).toContain('19 December 2026');
  });

  it('un payload que no cumple la forma esperada falla indicando solo los campos, nunca sus valores', async () => {
    const error = await render('doubleCheck.pending', 'es', { payload: { targetType: 'IDEA_APPROVAL', targetTitle: 'x', token: 'corto-pero-secreto', otp: 'no-es-un-codigo', expiresAt: IN_3_DAYS } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidPayloadError);
    expect((error as Error).message).toContain('token');
    expect((error as Error).message).toContain('otp');
    expect((error as Error).message).not.toContain('corto-pero-secreto');
    expect((error as Error).message).not.toContain('no-es-un-codigo');
  });

  it('una plantilla que no está en el catálogo se rechaza con un error propio', async () => {
    await expect(render('no.existe', 'es')).rejects.toBeInstanceOf(UnknownTemplateError);
  });

  it('solo se borran los campos secretos y solo de las plantillas que los tienen', () => {
    const payload = { targetType: 'IDEA_APPROVAL', targetTitle: 'Patio', token: 'T'.repeat(43), otp: '123456', expiresAt: IN_3_DAYS };
    expect(scrubSecrets('doubleCheck.pending', payload)).toEqual({ targetType: 'IDEA_APPROVAL', targetTitle: 'Patio', expiresAt: IN_3_DAYS });
    expect(scrubSecrets('auth.otp', { code: '123456', minutes: 10 })).toEqual({ minutes: 10 });
    expect(scrubSecrets('auth.magicLink', { url: 'https://korum.test/x', minutes: 15 })).toEqual({ minutes: 15 });
    expect(scrubSecrets('refund.issued', { initiativeId: 1, amountCents: 5 })).toEqual({ initiativeId: 1, amountCents: 5 });
    expect(scrubSecrets('doubleCheck.pending', {})).toEqual({});
    expect(scrubSecrets('doubleCheck.pending', null)).toBeNull();
  });

  it('un enlace o código no se envía caducado: por su fecha, o por una hora desde que se escribió si no la tiene', () => {
    const createdAt = new Date(NOW.getTime() - 2 * SECRET_MESSAGE_DEFAULT_TTL_MS);
    expect(secretsExpired({ templateKey: 'doubleCheck.pending', payloadJson: { expiresAt: IN_3_DAYS }, createdAt }, NOW)).toBe(false);
    expect(secretsExpired({ templateKey: 'doubleCheck.pending', payloadJson: { expiresAt: new Date(NOW.getTime() - 1).toISOString() }, createdAt }, NOW)).toBe(true);
    expect(secretsExpired({ templateKey: 'auth.otp', payloadJson: { code: '123456', minutes: 10 }, createdAt }, NOW)).toBe(true);
    expect(secretsExpired({ templateKey: 'auth.otp', payloadJson: { code: '123456', minutes: 10 }, createdAt: NOW }, NOW)).toBe(false);
    // Los avisos sin secretos nunca caducan por esto.
    expect(secretsExpired({ templateKey: 'refund.issued', payloadJson: {}, createdAt }, NOW)).toBe(false);
  });

  it('no se escribe a quien no tiene destinatario real (cuenta suprimida, vacío, sin @ o dominio .invalid)', () => {
    for (const address of ['', '  ', 'suprimida-u1@anonimizado.invalid', 'a@b.INVALID', 'sin-arroba']) expect(isUndeliverableAddress(address), address).toBe(true);
    for (const address of ['familia@correo.es', 'Madre.Pérez@colegio.cat']) expect(isUndeliverableAddress(address), address).toBe(false);
  });

  it('la espera entre reintentos crece y se queda en el último escalón', () => {
    const delays = [1, 2, 3, 4, 5, 6, 20].map(retryDelayMs);
    expect(delays[0]).toBe(60_000);
    for (let index = 1; index < 5; index += 1) expect(delays[index]!).toBeGreaterThan(delays[index - 1]!);
    expect(delays[5]).toBe(delays[4]);
    expect(delays[6]).toBe(delays[4]);
  });
});

describe('Sprint 5.23 · el QR tributario en el email del recibo', () => {
  const qrUrl = 'https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674&numserie=FS-2026-0001&fecha=04-11-2026&importe=0.55';
  const invoice = { status: 'ISSUED' as const, invoiceNumber: 'FS-2026-0001', issuedAt: NOW, issuerName: 'KORUM Plataforma SL', issuerTaxId: 'B12345674', lines: [{ kind: 'DIGITAL_FEE', totalAmountCents: 55 }], baseAmountCents: 45, taxAmountCents: 10, totalAmountCents: 55, rectifiedCents: 0, url: `${APP_URL}/api/factura?t=1.abc`, verifactuQrUrl: qrUrl };

  it.each(LOCALES)('en %s: «QR tributario:» y la leyenda en castellano, el enlace a la AEAT y el QR en PNG adjunto', async (locale) => {
    const rendered = await render('refund.issued', locale, { invoice });
    expect(rendered.html).toContain('data-email-block="verifactu"');
    expect(rendered.html).toContain('Factura verificable en la sede electrónica de la AEAT');
    expect(rendered.html).toContain(qrUrl.replaceAll('&', '&amp;'));
    expect(rendered.text).toContain('QR tributario:\nFactura verificable en la sede electrónica de la AEAT');
    const attachment = rendered.attachments.find((file) => file.filename === 'qr-tributario-FS-2026-0001.png');
    expect(attachment?.contentType).toBe('image/png');
    expect(Buffer.from(attachment?.contentBase64 ?? '', 'base64').subarray(1, 4).toString('latin1')).toBe('PNG');
  });

  it('sin envío a la AEAT, ni bloque ni adjunto', async () => {
    const plain = await render('refund.issued', 'es', { invoice: { ...invoice, verifactuQrUrl: null } });
    expect(plain.html).not.toContain('data-email-block="verifactu"');
    expect(plain.attachments).toEqual([]);
  });
});

describe('QA-NOT01 · adaptador de Brevo', () => {
  const message: EmailMessage = {
    to: 'familia@correo.es',
    fromAddress: 'no-responder@korum.test',
    fromName: 'AMPA Sol vía KORUM',
    replyTo: 'ayuda@korum.test',
    subject: 'Asunto',
    html: '<p>Hola</p>',
    text: 'Hola',
    attachments: [{ filename: 'PASE.png', contentType: 'image/png', contentBase64: 'AAAA' }],
    idempotencyKey: 'ticket.pass:1'
  };
  const respond = (status: number, body: unknown = {}) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

  it('envía el mensaje a la API transaccional con la clave en la cabecera y devuelve el identificador del proveedor', async () => {
    const fetchImpl = respond(201, { messageId: '<abc@brevo>' });
    expect(await new BrevoEmailProvider('xkeysib-secreta-0123456789', fetchImpl).send(message)).toEqual({ providerMessageId: '<abc@brevo>' });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect((init.headers as Record<string, string>)['api-key']).toBe('xkeysib-secreta-0123456789');
    expect(JSON.parse(String(init.body))).toMatchObject({
      sender: { name: 'AMPA Sol vía KORUM', email: 'no-responder@korum.test' },
      to: [{ email: 'familia@correo.es' }],
      replyTo: { email: 'ayuda@korum.test' },
      subject: 'Asunto',
      htmlContent: '<p>Hola</p>',
      textContent: 'Hola',
      attachment: [{ name: 'PASE.png', content: 'AAAA' }]
    });
  });

  it('un 400 es permanente; la clave rechazada, el límite, los 5xx y los cortes de red se reintentan', async () => {
    const outcome = async (fetchImpl: typeof fetch) => new BrevoEmailProvider('k'.repeat(20), fetchImpl).send(message).catch((error: unknown) => error as EmailSendError);
    expect(await outcome(respond(400))).toMatchObject({ permanent: true });
    for (const status of [429, 500, 503]) expect(await outcome(respond(status)), String(status)).toMatchObject({ permanent: false });
    // Clave revocada o remitente no autorizado: es de configuración, el mensaje espera y no gasta intentos.
    for (const status of [401, 403]) expect(await outcome(respond(status)), String(status)).toBeInstanceOf(EmailConfigurationError);
    expect(await outcome(vi.fn(async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch)).toMatchObject({ permanent: false });
    expect(await outcome(respond(201, {}))).toMatchObject({ permanent: false });
  });

  it('el error no repite la dirección del destinatario ni la clave', async () => {
    const error = (await new BrevoEmailProvider('xkeysib-secreta-0123456789', respond(400, { message: 'invalid familia@correo.es' })).send(message).catch((caught: unknown) => caught)) as Error;
    expect(error.message).not.toContain('familia@correo.es');
    expect(error.message).not.toContain('xkeysib');
  });
});

describe('QA-NOT02 · modo vista previa y elección de proveedor', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'korum-email-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    invalidateSettingsCache();
  });

  it('guarda el HTML, el texto y los adjuntos para abrirlos en el navegador, sin enviar nada', async () => {
    const provider = new PreviewEmailProvider({ directory });
    const email = await render('ticket.pass', 'es', { initiative: initiative('EVENT') });
    const { providerMessageId } = await provider.send({ to: 'familia@correo.es', fromAddress: 'a@korum.test', fromName: 'KORUM', subject: email.subject, html: email.html, text: email.text, attachments: email.attachments, idempotencyKey: 'ticket.pass:9' });
    expect(providerMessageId).toMatch(/^preview-[0-9a-f]{16}$/);
    const names = (await readdir(directory)).sort();
    const file = names.find((name) => name.endsWith('.txt'))?.slice(0, -'.txt'.length) ?? '';
    expect(file).toMatch(new RegExp(`^\\d{13}-${providerMessageId}$`));
    expect(names).toEqual([`${file}-PASE-2026-000012.ics`, `${file}-PASE-2026-000012.png`, `${file}.html`, `${file}.txt`]);
    expect(await readFile(path.join(directory, `${file}.txt`), 'utf8')).toContain('Para: familia@correo.es');
    expect(provider.sent).toHaveLength(1);
  });

  const fakeDb = (settings: Record<string, unknown>) =>
    ({ platformSetting: { findUnique: async ({ where }: { where: { key: string } }) => (where.key in settings ? { valueJson: settings[where.key] } : null) }, platformSecret: { findUnique: async () => null } }) as unknown as Db;
  const KEYRING = createKeyring({ version: 1, key: Buffer.alloc(32, 7).toString('base64') });

  it('con PAYCOMET_MODE=mock siempre es la vista previa: un entorno con cobros simulados nunca envía emails reales', async () => {
    vi.stubEnv('PAYCOMET_MODE', 'mock');
    expect((await getEmailProvider(fakeDb({ 'email.provider': 'brevo' }), KEYRING)).name).toBe('preview');
  });

  it('con sandbox o live exige el proveedor y su clave; sin ellos lanza un error de configuración, no pierde mensajes', async () => {
    vi.stubEnv('PAYCOMET_MODE', 'sandbox');
    vi.stubEnv('EMAIL_API_KEY', '');
    await expect(getEmailProvider(fakeDb({ 'email.provider': 'brevo' }), KEYRING)).rejects.toBeInstanceOf(EmailConfigurationError);
    invalidateSettingsCache();
    vi.stubEnv('EMAIL_API_KEY', 'xkeysib-de-respaldo-0123456789');
    expect((await getEmailProvider(fakeDb({ 'email.provider': 'brevo' }), KEYRING)).name).toBe('brevo');
    invalidateSettingsCache();
    await expect(getEmailProvider(fakeDb({ 'email.provider': 'smtp' }), KEYRING)).rejects.toBeInstanceOf(EmailConfigurationError);
  });
});

describe('vista previa local de todas las plantillas', () => {
  /**
   * Para revisar a ojo cómo queda cada email: `EMAIL_PREVIEW=1 npx vitest run tests/unit/email-outbox.spec.ts` (en PowerShell:
   * `$env:EMAIL_PREVIEW=1; npx vitest run tests/unit/email-outbox.spec.ts`) deja un `.html` y un `.txt` por plantilla e idioma en
   * `.email-preview/` (carpeta ignorada por git). Sin la variable, esta prueba no hace nada.
   */
  it.runIf(process.env.EMAIL_PREVIEW === '1')('escribe .email-preview/{plantilla}.{idioma}.html y .txt', async () => {
    const directory = path.join(process.cwd(), '.email-preview');
    await mkdir(directory, { recursive: true });
    for (const templateKey of Object.keys(SAMPLES)) {
      for (const locale of LOCALES) {
        const email = await render(templateKey, locale, { initiative: initiative(templateKey === 'ticket.pass' ? 'EVENT' : templateKey.startsWith('voucher.') ? 'VOUCHER' : null) });
        const name = `${templateKey}.${locale}`;
        await writeFile(path.join(directory, `${name}.html`), email.html, 'utf8');
        await writeFile(path.join(directory, `${name}.txt`), `Asunto: ${email.subject}

${email.text}`, 'utf8');
        for (const attachment of email.attachments) await writeFile(path.join(directory, `${name}-${attachment.filename}`), Buffer.from(attachment.contentBase64, 'base64'));
      }
    }
    expect((await readdir(directory)).filter((file) => file.endsWith('.html'))).toHaveLength(Object.keys(SAMPLES).length * LOCALES.length);
  });
});

describe('Sprint 5.25c · la página del logro desde el aviso de una meta conseguida (R-25, decisión 252)', () => {
  const reached = { ...initiative(), status: 'GOAL_REACHED' };

  it('con la meta cerrada, también con el Auto-Impulso: el enlace a «Así lo conseguisteis», sin invitar a recomendar', async () => {
    for (const payload of [{ initiativeId: 7, closedEarly: false }, { initiativeId: 7, selfBoostCents: 30_000 }]) {
      const mail = await render('initiative.goalReached', 'es', { initiative: reached, payload });
      expect(mail.text).toContain(`${APP_URL}/colegio-sol/logros/7`);
      expect(mail.text).not.toContain('recomienda=');
      expect(mail.text).not.toMatch(/REC-|AMPA o club/);
    }
  });

  it('con la campaña aún abierta o suspendida, sin enlace', async () => {
    const open = await render('initiative.goalReached', 'es', { payload: { initiativeId: 7, stillOpen: true } });
    const suspended = await render('initiative.goalReached', 'es', { initiative: { ...reached, suspended: true } });
    for (const mail of [open, suspended]) expect(mail.text).not.toContain('/logros/7');
  });

  it('el enlace depende del estado al enviar: con la campaña liquidada va; reabierta por un contracargo o devuelta, no', async () => {
    const payload = { initiativeId: 7, closedEarly: false };
    const settled = await render('initiative.goalReached', 'es', { initiative: { ...reached, status: 'CLOSED' }, payload });
    expect(settled.text).toContain('/colegio-sol/logros/7');
    for (const status of ['FUNDRAISING', 'REFUNDED']) {
      const mail = await render('initiative.goalReached', 'es', { initiative: { ...reached, status }, payload });
      expect(mail.text).not.toContain('/logros/7');
    }
  });
});
