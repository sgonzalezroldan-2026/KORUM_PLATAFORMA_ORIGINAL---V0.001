/**
 * Sobre qué se escribe cada fila de la auditoría (Sprint 5.8a): tipos de objetivo del visor, motivos de cambio de estado y estados de una iniciativa.
 * Funciones puras, sin base de datos.
 */

/**
 * Tipos de objetivo con nombre propio en el visor. La auditoría los ha escrito de dos maneras (`EscrowPayout` y `ESCROW_PAYOUT`): se comparan sin
 * mayúsculas ni guiones bajos. Un tipo que no está aquí se enseña tal cual.
 */
const TARGET_KEYS = [
  'Initiative', 'Organization', 'EscrowPayout', 'ActivityFundPayout', 'Idea', 'IdeaApproval', 'Contribution', 'Sponsor', 'User', 'Passkey', 'Invoice', 'KybDocument', 'FileAsset', 'GateSession',
  'SupportTicket', 'PrivacyRequest', 'SignerHandover', 'ResizePoll', 'WalletSubscription', 'PlatformSetting', 'PlatformSecret', 'GlobalConfig', 'GlobalCategory', 'MedalTier', 'OpsAlert', 'PricingAlert',
  'Job', 'Console', 'Route', 'SuperadminSession', 'Account', 'TicketPass', 'AuditLog', 'OrganizationMember', 'PaymentOrder', 'PaymentMethodToken', 'WebhookEvent', 'MedalTierConfig', 'Gate',
  'EscrowPayoutSplit', 'ActivityFundSplit', 'OrganizationSuspension', 'OrganizationExit', 'ChargebackCase', 'EntityDebt', 'ChargebackCaseReview',
  'EntityDebtPayment', 'KorumServiceRequest'
] as const;
export type AuditTargetKey = (typeof TARGET_KEYS)[number];
export const AUDIT_TARGET_KEYS: readonly AuditTargetKey[] = TARGET_KEYS;

const squash = (value: string) => value.replace(/_/g, '').toLowerCase();
const TARGET_BY_SQUASHED = new Map<string, AuditTargetKey>(TARGET_KEYS.map((key) => [squash(key), key]));
export const auditTargetKeyOf = (targetType: string): AuditTargetKey | null => TARGET_BY_SQUASHED.get(squash(targetType)) ?? null;

/** Todas las formas en que la auditoría ha escrito el tipo «iniciativa», para buscar por ella. */
export const INITIATIVE_TARGET_TYPES = ['Initiative', 'INITIATIVE'] as const;

/** Motivos de un cambio de estado de una iniciativa (`initiative.status_changed`). */
export const STATUS_CHANGE_REASONS = [
  'PUBLISHED', 'GOAL_REACHED', 'DEADLINE_PASSED', 'DRAFT_DISCARDED', 'PAYOUT_SENT', 'ENTITY_CHOSE_REFUND', 'RESIZE_VOTE_OPENED', 'RESIZE_VOTE_WITHOUT_PROJECT', 'RESIZE_VOTE_APPROVED',
  'RESIZED_LEFT_EMPTY', 'ALL_REFUNDED', 'REOPENED_BY_REVERSAL', 'EVENT_DATE_REACHED', 'EVENT_CANCELLED', 'EVENT_RESCHEDULED', 'EVENT_EMPTIED',
  'VOUCHER_SALE_CLOSED', 'VOUCHER_SALE_CANCELLED', 'SUSPENSION_REFUND', 'AUTO_REFUND_NO_DECISION', 'AUTO_REFUND_NO_VOTE',
  'DEADLINE_WITH_GOAL', 'CLOSED_EARLY_BY_ENTITY', 'CLOSED_BY_CHARGE', 'CLOSED_BY_DEBT', 'DEADLINE_WITH_SELF_BOOST'
] as const;
export type StatusChangeReason = (typeof STATUS_CHANGE_REASONS)[number];
export const isStatusChangeReason = (value: unknown): value is StatusChangeReason => typeof value === 'string' && (STATUS_CHANGE_REASONS as readonly string[]).includes(value);

export const INITIATIVE_STATUSES = ['BUDGETING', 'FUNDRAISING', 'GOAL_REACHED', 'CLOSED', 'EXPIRED', 'RESIZE_VOTING', 'REFUNDING', 'REFUNDED', 'CANCELLED'] as const;
export type AuditInitiativeStatus = (typeof INITIATIVE_STATUSES)[number];
export const isInitiativeStatus = (value: unknown): value is AuditInitiativeStatus => typeof value === 'string' && (INITIATIVE_STATUSES as readonly string[]).includes(value);
