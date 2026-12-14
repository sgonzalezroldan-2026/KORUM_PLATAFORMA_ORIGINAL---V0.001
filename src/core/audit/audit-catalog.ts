/**
 * Catálogo de la auditoría (Sprint 5.8a): qué acciones escribe la aplicación en `AuditLog`, a qué familia pertenece cada una y cuáles puede ver una
 * entidad en su panel. Es la única lista: el visor filtra con ella, los textos de `messages/{es,ca,en}.json` (`audit.actions.*`) la siguen una a una
 * (`tests/unit/audit-catalog.spec.ts`) y las pruebas de integración fallan si alguna escribe una acción que no está aquí (`tests/integration/global-setup.ts`).
 * Funciones puras, sin base de datos.
 */

export const AUDIT_CATEGORIES = ['security', 'korumAccess', 'signatures', 'money', 'campaigns', 'ideas', 'gate', 'sponsors', 'entity', 'account', 'support', 'platform', 'system'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

/** Familias que solo ve KORUM: sus propias consultas a una entidad, los cambios de la plataforma y las tareas automáticas. */
export const CONSOLE_ONLY_CATEGORIES: ReadonlySet<AuditCategory> = new Set(['korumAccess', 'platform', 'system']);

const BY_CATEGORY: Record<AuditCategory, readonly string[]> = {
  security: [
    'tenant.access_denied',
    'tenant.access_denied_over_cap',
    'tenant.resource_not_found',
    'tenant.resource_outside_tenant',
    'auth.sign_in_failed_repeatedly',
    'account.email_change_locked',
    'account.email_change_reverted',
    'account.certificate_denied',
    'account.passkey_delete_denied',
    'api.panel_cover_denied',
    'api.panel_exempt_evidence_denied',
    'api.panel_support_attachment_denied',
    'api.admin_support_attachment_denied',
    'api.panel_dossier_denied',
    'api.panel_entity_image_denied',
    'api.panel_fund_receipt_denied',
    'api.panel_kyb_open_denied',
    'api.panel_kyb_upload_denied',
    'api.panel_logros_denied',
    'api.panel_medalla_denied',
    'api.panel_modelo182_denied',
    'api.panel_payout_invoice_denied',
    'api.panel_direct_upload_denied',
    'api.panel_payout_invoice_open_denied',
    'api.panel_debt_receipt_denied',
    'api.panel_zero_balance_denied',
    'api.panel_sponsor_logo_denied',
    'api.panel_sponsor_invoice_denied',
    'double_check.denied',
    'double_check.otp_locked',
    'double_check.request_rate_limited',
    'double_check.wrong_signer',
    'activity_fund.rate_limited',
    'expired.rate_limited',
    'campaign.rate_limited',
    'event.rate_limited',
    'voucher.rate_limited',
    'payout.rate_limited',
    'organization.general_email_rate_limited',
    'file.not_available',
    'gate.pin_blocked',
    'gate.pin_failed',
    'gate.qr_invalid',
    'gate.qr_other_event',
    'gate.request_limited',
    'gate.session_rejected',
    'voucher.qr_invalid',
    'voucher.qr_other_sale',
    'idea.chat_access_denied',
    'kyb.document_not_found',
    'panel.medal_kit_denied',
    'pledge.access_denied',
    'tax.model182_denied'
  ],
  // Abrir la copia bloqueada de una entidad cerrada (Sprint 5.10d): solo para una reclamación o una autoridad; la entidad ya no tiene panel.
  korumAccess: ['superadmin.access', 'organization.blocked_copy_opened'],
  signatures: [
    'double_check.challenge_issued',
    'double_check.signed',
    'double_check.signature_superseded',
    'signer.cosigner_invitation_corrected',
    'signer.handover_cancelled',
    'signer.handover_completed',
    'signer.handover_proposed',
    'signer.handover_resent',
    'signer.role_label_updated',
    'signer.signature_mode_changed',
    'account.invitation_accepted',
    'organization.resend_invitation'
  ],
  money: [
    'payout.requested',
    'payout.updated',
    'payout.approved',
    'payout.auto_delivered',
    'payout.closed_by_charge',
    'payout.closed_by_debt',
    // La liquidación que esperaba firmas, anulada por la propia base al devolverse o cancelarse su campaña (Sprint 5.20c3c, N83).
    'payout.cancelled',
    'entity_charge.created',
    'entity_debt.created',
    'entity_debt.collected',
    'entity_debt.forgiven',
    'entity_debt.written_off',
    'entity_debt.extended',
    'entity_debt.block_lifted',
    // Deuda manual por un incumplimiento (Sprint 5.20c3, decisión 196) y la descarga del justificante de una penalización.
    'entity_debt.breach_imposed',
    'entity_debt.receipt_downloaded',
    // Pago desde el panel y «descontad toda la deuda» (Sprint 5.20c2, decisiones 188, 201 a 203).
    'entity_debt.payment_started',
    'entity_debt.payment_completed',
    'entity_debt.payment_failed',
    'entity_debt.payment_excess_refunded',
    'entity_debt.payment_excess_refunded_after_chargeback',
    'entity_debt.payment_refund_rejected',
    'entity_debt.payment_refund_unknown',
    'entity_debt.payment_charged_back',
    // Pagar a KORUM algo que no es una deuda (Sprint 5.20c4, decisiones 232 a 234): la aportación voluntaria y los servicios que pide KORUM.
    'korum_payment.started',
    'korum_payment.completed',
    'korum_payment.failed',
    'korum_payment.excess_refunded',
    'korum_payment.excess_refunded_after_chargeback',
    'korum_payment.refund_rejected',
    'korum_payment.refund_unknown',
    'korum_payment.charged_back',
    'korum_service.requested',
    'korum_service.withdrawn',
    'entity_debt.full_deduction_on',
    'entity_debt.full_deduction_off',
    'entity_debt.full_deduction_cleared',
    'payout.invoice_opened',
    'payout.invoice_uploaded',
    'payout.signatures_rejected',
    'payout.split_resolved',
    'payout.splits_replanned',
    'activity_fund.payout_requested',
    'activity_fund.payout_approved',
    'activity_fund.auto_delivered',
    // La deuda de la entidad con KORUM se llevó todo lo que salía del Fondo: la plataforma la cerró sin firmas ni envío (Sprint 5.20c2b).
    'activity_fund.closed_by_debt',
    'activity_fund.payout_cancelled',
    'activity_fund.receipt_downloaded',
    'activity_fund.signatures_rejected',
    'activity_fund.split_resolved',
    'payment.chargeback',
    'chargeback.case_opened',
    'chargeback.case_resolved',
    'chargeback.case_opened_internal',
    'chargeback.case_resolved_internal',
    // La revisión de un contracargo cerrado que se reclamó a la entidad y la transferencia con la que KORUM le devuelve lo pagado (Sprint 5.20c3c, N35).
    'chargeback.case_reviewed',
    'chargeback.review_return_sent',
    // Un aviso de PAYCOMET revisado a mano y un aviso de devolución repetido, que no se asienta (Sprint 5.20c3c, N48 y N67): solo en la consola.
    'payment.notice_reviewed',
    // Deshacer esa revisión para volver a asentarlo (Sprint 5.20c3d, decisión 228): también solo en la consola.
    'payment.notice_review_undone',
    'payment.refund_notice_repeated',
    'payment.partial_refund_reviewed',
    'payment.partial_refund_reviewed_internal',
    'payment.refund_after_settlement',
    'payment.refund_reactivated',
    'payment.refund_rejected',
    'payment.refund_resolved',
    'payment.refund_unknown',
    // El Auto-Impulso como bonificación sobre la comisión (Sprint 5.21, decisiones 81 y 239): armado y desarmado en silencio, aplicado al cerrar (la entidad lo
    // ve: se le avisa como una sorpresa), no aplicado (lo que faltaba pasaba del tope o la campaña estaba suspendida) y quitado (un contracargo la reabrió o
    // KORUM devolvió el dinero de la campaña suspendida).
    'selfboost.armed',
    'selfboost.disarmed',
    'selfboost.applied',
    'selfboost.not_applied',
    'selfboost.withdrawn',
    // «KORUM cubre la pasarela» de una campaña (Sprint 5.20a2, decisión 174): la entidad ve quién y cuándo.
    'initiative.gateway_covered',
    'initiative.gateway_uncovered',
    'initiative.gateway_cover_internal',
    'invoice.issued',
    'invoice.rectified',
    // Facturas simplificadas a quien compra (Sprint 5.20b, decisión 21) y la decisión del Super-Admin sobre la factura de un comercio con contracargo (decisión 182).
    'invoice.simplified_issued',
    'invoice.simplified_rectified',
    'invoice.chargeback_voided',
    'invoice.chargeback_kept',
    // Descargar una factura de KORUM en PDF (Sprint 5.20b): la entidad, las de sus liquidaciones; la consola, cualquiera.
    'invoice.downloaded',
    'invoice.accepted',
    'invoice.rejected',
    'invoice.registration_issue',
    'invoice.registration_resolved',
    'invoice.registration_retry',
    'invoice.registration_unknown',
    'tax.model182_exported',
    'dossier.downloaded',
    'pledge.started',
    'pledge.paused',
    'pledge.resumed',
    'pledge.cancelled',
    'pledge.withdrawal_cancelled',
    'pledge.service_disabled_cancelled',
    'pledge.withdrawal_lookup',
    'pledge.campaign_changed'
  ],
  campaigns: [
    'initiative.status_changed',
    'initiative.closed',
    'initiative.expired',
    'initiative.refund_decided',
    'initiative.goal_surpassed',
    'initiative.closed_early',
    'initiative.auto_refunded',
    'initiative.refunded',
    'initiative.resize_vote_launched',
    'initiative.resize_rejected',
    'initiative.resized',
    'initiative.resized_emptied',
    'initiative.resized_rescaled',
    'event.date_reached',
    'event.cancelled',
    'event.rescheduled',
    'event.reschedule_refund',
    'voucher.sale_closed',
    'voucher.sale_cancelled',
    'voucher.dates_changed',
    'voucher.purchase_refunded',
    'initiative.cover_published',
    'initiative.cover_removed',
    'studio.initiative_saved',
    'studio.initiative_published',
    'studio.draft_discarded',
    'studio.exempt_category_saved',
    'studio.semantic_lock_triggered',
    'studio.semantic_lock_after_publish',
    'studio.tariff_accepted',
    'studio.public_text_changed',
    'exempt_review.submitted',
    'exempt_review.withdrawn',
    'exempt_review.approved',
    'exempt_review.auto_approved',
    'exempt_review.rejected',
    'exempt_review.published',
    'exempt_review.publish_failed',
    'exempt_review.text_changed',
    'exempt_review.evidence_uploaded',
    'exempt_review.evidence_removed',
    'exempt_review.evidence_opened',
    'resize.link_resent',
    'resize.non_voters_refunded',
    'resize.tallied',
    'resize.vote_option',
    'resize.vote_refund',
    'achievement.photo_published', 'achievement.photo_removed',
    'achievement.thanks_saved'
  ],
  ideas: ['idea.approved', 'idea.converted', 'idea.rejected', 'idea.replied', 'idea.signature_revalidated'],
  gate: ['gate.check_in', 'gate.refunded_pass_used', 'gate.code_rotated', 'gate.pin_revoked', 'gate.pin_set', 'gate.session_opened', 'gate.session_revoked', 'gate.sync', 'voucher.redeemed'],
  sponsors: [
    'sponsor.approved',
    'sponsor.rejected',
    'sponsor.late_charge_pooled',
    'sponsor.entity_charge_pooled',
    'sponsor.logo_published',
    'sponsor.pool_assigned',
    'sponsor.renewal_chained',
    'sponsor.renewal_invited',
    'sponsor.renewal_link_sent',
    'sponsor.renewal_refunded',
    'sponsor.renewal_rule_saved',
    'sponsor.donation_received',
    'sponsor.amplified',
    'sponsor.mode_changed',
    'sponsor.thanks_changed',
    'sponsor.thanks_hidden',
    'sponsor.thanks_shown',
    // Plazos, factura de la entidad, renovación y bajas (Sprint 5.16c).
    'sponsor.tacitly_admitted',
    'sponsor.entity_invoice_uploaded',
    'sponsor.duplicate_refunded',
    'sponsor.duplicate_released',
    'sponsor.renewal_opt_out'
  ],
  entity: [
    'organization.registered',
    'organization.branding_updated',
    'organization.category_added',
    'organization.category_rule_set',
    'organization.groups_updated',
    'organization.image_published',
    'organization.image_removed', 'organization.image_removed_by_korum',
    'organization.settings_updated',
    // Domicilio fiscal de la entidad (Sprint 5.20b, decisión 183): consta que cambió, nunca el valor.
    'organization.fiscal_address_updated',
    'organization.tariffs_updated',
    // Meta máxima propia de la entidad (Sprint 5.18b, decisión 146).
    'organization.goal_cap_updated',
    // Tope de campañas al 0 % y coste de PAYCOMET propios de la entidad (Sprint 5.20a2, decisiones 166, 167 y 172).
    'organization.exempt_slots_updated',
    'organization.gateway_rates_updated',
    // Coste por devolución y umbrales de las deudas propios de la entidad (Sprint 5.20c2b, decisiones 187, 208 y 209).
    'organization.refund_fee_updated',
    'organization.debt_rules_updated',
    // Baja y suspensión (Sprint 5.10d): la entidad ve en su registro quién, cuándo y por qué.
    'organization.suspended',
    'organization.suspension_lifted',
    // Una deuda pagada que no levanta la suspensión porque KORUM ya anunció el cierre de la entidad (Sprint 5.20c2, decisión 206).
    'entity_debt.suspension_kept',
    'organization.suspension_funds_decided',
    'organization.suspension_fund_released',
    'organization.closure_announced',
    'organization.closure_cancelled',
    'organization.closure_effective',
    'organization.exit_requested',
    'organization.exit_cancelled',
    // Baja con deuda o contracargos abiertos (Sprint 5.20c3b, decisiones 216 y 217): la «baja operativa» y el certificado de saldo cero.
    'organization.exit_operational',
    'organization.exit_download_started',
    'organization.exit_closed',
    'organization.zero_balance_certificate_downloaded',
    'kyb.cif_released',
    'kyb.document_opened',
    'kyb.document_uploaded',
    'kyb.identity_updated',
    'kyb.rejected',
    'kyb.submitted',
    'kyb.verified',
    'panel.medal_kit_downloaded',
    'medal.campaign_counted',
    'medal.level_up',
    'quota.period_assigned',
    'quota.renewed',
    // Exenciones con plazo (Sprint 5.18a2): una parte que caduca sin usarse entera y un saldo que pasa a seguirse por partes.
    'exemption.expired',
    'exemption.balance_tracked'
  ],
  account: [
    'account.passkey_added',
    'account.passkey_deleted',
    'account.email_change_requested',
    'account.email_changed',
    'privacy.account_name_rectified',
    'privacy.erasure_blocked',
    'privacy.erasure_completed',
    'privacy.export',
    'privacy.request_closed',
    'privacy.request_opened'
  ],
  // Los adjuntos del buzón prioritario (Sprint 5.20c3d, decisión 226): subirlos y abrirlos.
  support: ['support.attachment_opened', 'support.attachment_uploaded', 'support.direct_email_sent', 'support.korum_message_created', 'support.platform_answered', 'support.ticket_answered', 'support.ticket_created', 'support.ticket_follow_up', 'support.reply_reported', 'support.reply_hidden', 'support.reply_kept', 'support.reply_restored', 'support.image_request_closed'],
  platform: [
    'settings.connection_tested',
    'settings.secret.deleted',
    'settings.secret.updated',
    'settings.setting.cleared',
    'settings.setting.updated',
    'rules.category_added',
    'rules.category_rule_set',
    'rules.global_updated',
    'rules.medals_updated',
    'rules.goal_cap_updated',
    'rules.exempt_slots_updated',
    'rules.chargeback_fee_updated',
    'rules.refund_fee_updated',
    'rules.risk_alerts_updated',
    'rules.debt_rules_updated',
    'tariff.negative_return_fixed',
    'superadmin.bootstrapped',
    'superadmin.invitation_cancelled',
    'superadmin.invited',
    'superadmin.revoked',
    'superadmin.confidentiality_accepted',
    'superadmin.access_reviewed',
    'ops_alert.resolved',
    'ops_alert.resolved_with_note',
    'outbox.requeued',
    'PRICING_ALERT_ACKNOWLEDGED'
  ],
  // Cada envío de facturas a la AEAT (Sprint 5.23): cuántas, con qué resultado y su CSV.
  system: ['job.completed', 'job.failed', 'privacy.unverified_signup_deleted', 'verifactu.submission']
};

const CATEGORY_OF = new Map<string, AuditCategory>(AUDIT_CATEGORIES.flatMap((category) => BY_CATEGORY[category].map((action) => [action, category] as const)));

/** Todas las acciones conocidas, en el orden de sus familias. */
export const AUDIT_ACTIONS: readonly string[] = AUDIT_CATEGORIES.flatMap((category) => BY_CATEGORY[category]);

/**
 * Acciones de una **persona** y no de la entidad (auditoría de seguridad del 5.8a): su aportación mensual de Mi Hucha, su cuenta, sus llaves, sus derechos de
 * privacidad y los intentos contra su cuenta. Aunque la fila lleve el identificador de una entidad, esa entidad no las ve: las aportaciones son anónimas (Regla 02)
 * y lo que una familia hace con su cuenta no es asunto de quien firma por el centro.
 */
export const PERSONAL_ACTIONS: readonly string[] = [
  ...BY_CATEGORY.account,
  'pledge.started',
  'pledge.paused',
  'pledge.resumed',
  'pledge.cancelled',
  'pledge.withdrawal_cancelled',
  'pledge.service_disabled_cancelled',
  'pledge.withdrawal_lookup',
  'pledge.campaign_changed',
  'pledge.access_denied',
  'auth.sign_in_failed_repeatedly',
  'account.email_change_locked',
  'account.email_change_reverted',
  'account.certificate_denied',
  'account.passkey_delete_denied'
];

/**
 * Lo que KORUM decide en silencio (Regla 02 §7): desde el Sprint 5.21, armar el Auto-Impulso, desarmarlo y no aplicarlo al cerrar: nadie fuera de KORUM sabe
 * que estaba armado, para no frenar las aportaciones (decisión 239). La entidad sí ve la bonificación aplicada y la quitada.
 */
export const KORUM_DISCRETION_ACTIONS: readonly string[] = ['selfboost.armed', 'selfboost.disarmed', 'selfboost.not_applied'];

/**
 * Lo que lleva el identificador de una entidad pero no se le enseña (auditoría de seguridad del 5.8a): el exceso de accesos denegados y el registro en Veri*factu de
 * las facturas que **KORUM** emite a los comercios (aceptaciones, rechazos, incidencias y reintentos). Como los ajustes de la plataforma, solo en la consola.
 */
export const KORUM_INTERNAL_ACTIONS: readonly string[] = [
  // Denegaciones que pasaron del tope de ruido de una entidad (`tenant-guard.ts`): se guardan enteras para la consola.
  'tenant.access_denied_over_cap',
  // Contracargos en revisión que no afectan a la entidad (nada de ese dinero le llegó, Sprint 5.19b, decisión 159): solo en la consola.
  'chargeback.case_opened_internal', 'chargeback.case_resolved_internal',
  // La revisión de una devolución parcial retenida con la nota del Super-Admin (Sprint 5.19c): la entidad ve la otra fila (qué se decidió, sin la nota).
  'payment.partial_refund_reviewed_internal',
  // Lo que el Super-Admin comprobó en PAYCOMET de un aviso que no se asienta, y el aviso de devolución repetido (Sprint 5.20c3c, N48 y N67): asuntos de KORUM con PAYCOMET.
  'payment.notice_reviewed', 'payment.notice_review_undone', 'payment.refund_notice_repeated',
  // El motivo de «KORUM cubre la pasarela» (Sprint 5.20a2): la entidad ve la otra fila y recibe el motivo por email; aquí se conserva aunque el email se purgue.
  'initiative.gateway_cover_internal',
  'invoice.accepted', 'invoice.rejected', 'invoice.registration_issue', 'invoice.registration_resolved', 'invoice.registration_retry', 'invoice.registration_unknown',
  // Las facturas simplificadas son de KORUM a quien compra (una por compra, Sprint 5.20b): en el registro de la entidad solo serían ruido. Y la factura de un comercio es de KORUM al comercio.
  'invoice.simplified_issued', 'invoice.simplified_rectified', 'invoice.chargeback_voided', 'invoice.chargeback_kept'];

/** Familia de seguridad: en el panel no se enseñan las filas que dejó el equipo de KORUM al consultar (serían sus consultas por otra puerta). */
export const SECURITY_ACTIONS: readonly string[] = BY_CATEGORY.security;

/** Acciones que una entidad puede ver de sí misma: las conocidas, menos las familias que son solo de KORUM y las acciones personales. Lista cerrada: una acción nueva no se enseña hasta clasificarla. */
export const ENTITY_VISIBLE_ACTIONS: readonly string[] = AUDIT_CATEGORIES.filter((category) => !CONSOLE_ONLY_CATEGORIES.has(category))
  .flatMap((category) => BY_CATEGORY[category])
  .filter((action) => !PERSONAL_ACTIONS.includes(action) && !KORUM_DISCRETION_ACTIONS.includes(action) && !KORUM_INTERNAL_ACTIONS.includes(action));

/** Familias que la entidad puede elegir en su filtro: las que le dejan algo que ver. */
export const ENTITY_CATEGORIES: readonly AuditCategory[] = AUDIT_CATEGORIES.filter((category) => BY_CATEGORY[category].some((action) => ENTITY_VISIBLE_ACTIONS.includes(action)));

/** Acciones de una familia que la entidad ve, pero nunca con su autora: la bandeja de soporte del centro contesta sin saber quién escribe, y un voto es de quien donó. */
export const ANONYMOUS_AUTHOR_ACTIONS: ReadonlySet<string> = new Set(['support.ticket_created', 'support.ticket_follow_up', 'support.reply_reported', 'resize.vote_option', 'resize.vote_refund', 'resize.link_resent']);

/**
 * Lecturas que también puede hacer el Super-Admin (abrir un documento del titular o una factura, descargar un justificante, un expediente, el Modelo 182 o el kit de medallas).
 * La entidad solo las ve cuando las hizo una persona que firma hoy por ella: si no, serían una forma indirecta de ver las consultas de KORUM.
 */
export const READ_ACTIONS: readonly string[] = ['kyb.document_opened', 'payout.invoice_opened', 'invoice.downloaded', 'activity_fund.receipt_downloaded', 'tax.model182_exported', 'panel.medal_kit_downloaded', 'dossier.downloaded', 'exempt_review.evidence_opened', 'support.attachment_opened', 'entity_debt.receipt_downloaded', 'organization.zero_balance_certificate_downloaded'];

/**
 * Sondeos de recursos. La aplicación responde igual a «no existe» y a «es de otra entidad»; el registro de la entidad tampoco los distingue (los dos salen como
 * `ENTITY_PROBE_ACTION`), o serviría para averiguar qué identificadores existen en otras entidades. La consola sí los ve por separado.
 */
export const PROBE_ACTIONS: readonly string[] = ['tenant.resource_not_found', 'tenant.resource_outside_tenant'];
export const ENTITY_PROBE_ACTION = 'tenant.resource_not_found';

export const isAuditCategory = (value: string): value is AuditCategory => (AUDIT_CATEGORIES as readonly string[]).includes(value);
export const isKnownAuditAction = (action: string): boolean => CATEGORY_OF.has(action);
/** Familia de una acción; `null` si aún no está en el catálogo (el visor de la consola la enseña como «sin clasificar»). */
export const auditCategoryOf = (action: string): AuditCategory | null => CATEGORY_OF.get(action) ?? null;
export const auditActionsOf = (category: AuditCategory): readonly string[] => BY_CATEGORY[category];

/** Forma de una acción que se puede buscar o usar como clave de traducción. */
export const AUDIT_ACTION_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[a-z0-9_]+){0,3}$/;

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
