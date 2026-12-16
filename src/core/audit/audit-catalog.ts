/**
 * Catálogo de la auditoría (Sprint 5.8a): qué acciones escribe la aplicación en `AuditLog`, a qué familia pertenece cada una y cuáles puede ver una
 * entidad en su panel. Es la única lista: el visor filtra con ella, los textos de `messages/{es,ca,en}.json` (`audit.actions.*`) la siguen una a una
 * (`tests/unit/audit-catalog.spec.ts`) y las pruebas de integración fallan si alguna escribe una acción que no está aquí (`tests/integration/global-setup.ts`).
 * Funciones puras, sin base de datos.
 */

import { AUDIT_CATEGORIES, BY_CATEGORY, CONSOLE_ONLY_CATEGORIES, type AuditCategory } from './audit-actions';

export { AUDIT_CATEGORIES, CONSOLE_ONLY_CATEGORIES, type AuditCategory } from './audit-actions';
export * from './audit-targets';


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
export const READ_ACTIONS: readonly string[] = ['kyb.document_opened', 'payout.invoice_opened', 'invoice.downloaded', 'activity_fund.receipt_downloaded', 'tax.model182_exported', 'panel.medal_kit_downloaded', 'dossier.downloaded', 'exempt_review.evidence_opened', 'support.attachment_opened', 'entity_debt.receipt_downloaded', 'organization.zero_balance_certificate_downloaded', 'organization.course_report_downloaded'];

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
