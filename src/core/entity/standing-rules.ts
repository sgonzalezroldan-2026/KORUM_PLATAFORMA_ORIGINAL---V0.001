import { z } from 'zod';
import { madridDayStart } from '@/core/audit/audit-query';

/**
 * Baja de la entidad, suspensión por el Super-Admin y fin del encargo (Sprint 5.10d, N22; condiciones para entidades §15, contrato de encargo §14). Funciones
 * puras: plazos, motivos y qué puede hacer una entidad suspendida. Las decisiones del promotor que se aplican aquí:
 *
 * - **Decisión 55:** la baja la pide una sola persona firmante, cualquiera de ellas, sin el Super-Admin. Lo que está en marcha termina con sus reglas; después,
 *   30 días para descargar; luego se cierra el acceso y se borra o se anonimiza lo que no tiene plazo legal.
 * - **Decisión 56:** suspensión de toda la entidad o de una campaña, con un motivo de la lista cerrada de condiciones §15.2 y sus hechos.
 * - **Decisión 96:** la página y las campañas suspendidas dejan de verse y de admitir pagos si el motivo es fraude, algo ilegal, «la ética» o lo exige PAYCOMET o
 *   una autoridad; con un motivo documental, una deuda o un incumplimiento que no daña a las familias, siguen visibles y admitiendo aportaciones.
 * - **Decisión 97:** el dinero de una campaña suspendida cerca de los 90 días de PAYCOMET lo decide el Super-Admin (devolverlo o dejar que la entidad lo liquide);
 *   a 15 días de la ventana (día 75 del primer cobro) se le avisa y, si nadie decide, la plataforma lo devuelve sola el día 78, antes del día 81, que es hasta
 *   cuando se supone que se puede devolver un cobro (Regla 02 §12). La entrega sin firmas a la cuenta de la entidad llega en el Sprint 5.19, no aquí.
 * - **Decisión 98:** una baja se anula desde el panel por quien la pidió o por la otra persona firmante mientras no hayan empezado los 30 días de descarga.
 * - **Decisión 99:** se confirman los tres matices de la revisión legal: lo imprescindible sigue abierto (las excepciones de abajo), «la ética» es una lista
 *   cerrada de tres casos y el cierre por KORUM se avisa 30 días antes, salvo fraude, incumplimientos graves repetidos o exigencia de una ley o una autoridad.
 */

export const SUSPENSION_REASONS = [
  'FRAUD',
  'ILLEGAL_USE',
  'ETHICS_HARMFUL_CONTENT',
  'ETHICS_FOREIGN_PURPOSE',
  'ETHICS_MISLEADING_MONEY',
  'KYB_DOCUMENTS',
  'SERIOUS_BREACH',
  'OVERDUE_DEBT',
  'PSP_OR_AUTHORITY'
] as const;
export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

/** Motivos que ocultan la página y paran los pagos (decisión 96). La migración tiene el mismo `CHECK`. */
const HIDING_REASONS: ReadonlySet<SuspensionReason> = new Set(['FRAUD', 'ILLEGAL_USE', 'ETHICS_HARMFUL_CONTENT', 'ETHICS_FOREIGN_PURPOSE', 'ETHICS_MISLEADING_MONEY', 'PSP_OR_AUTHORITY']);
export const suspensionHidesPublic = (reason: SuspensionReason): boolean => HIDING_REASONS.has(reason);

/**
 * Una deuda vencida es de la entidad, no de una campaña: la suspensión por ese motivo es siempre de toda la entidad (condiciones §7.6 y §15.2), que es la que se
 * levanta sola al pagarla y la que deja liquidar pagando primero la deuda (decisiones 206 y 207). Los demás motivos valen para la entidad o para una campaña.
 */
export const reasonFitsScope = (reason: SuspensionReason, entityWide: boolean): boolean => entityWide || reason !== 'OVERDUE_DEBT';

export const CLOSURE_SHORT_NOTICES = ['FRAUD', 'REPEATED_SERIOUS_BREACH', 'LAW_OR_AUTHORITY'] as const;
export type ClosureShortNotice = (typeof CLOSURE_SHORT_NOTICES)[number];

/** Plazos (tabla de plazos §3.9 y condiciones §15). */
export const EXIT_DOWNLOAD_DAYS = 30;
export const CLOSURE_NOTICE_DAYS = 30;
/** Días desde el primer cobro de una campaña suspendida: aviso al Super-Admin (15 antes de los 90) y devolución sola (antes del día 81). */
export const SUSPENDED_FUNDS_ALERT_DAY = 75;
export const SUSPENDED_FUNDS_AUTO_REFUND_DAY = 78;
/** Una persona del equipo de KORUM abre la copia bloqueada de una entidad cerrada para una reclamación o una autoridad: vale este tiempo y queda en la auditoría. */
export const BLOCKED_COPY_HOURS = 24;

const DAY_MS = 86_400_000;
export const addDays = (from: Date, days: number): Date => new Date(from.getTime() + days * DAY_MS);
export const daysSince = (from: Date, now: Date): number => Math.floor((now.getTime() - from.getTime()) / DAY_MS);

/**
 * Un aviso más corto solo cabe con su causa (condiciones §15.2): fraude, si se suspendió por fraude; incumplimientos graves repetidos, si fue por un incumplimiento
 * grave; y la exigencia de una ley o una autoridad, si fue por un uso ilegal o porque lo exige PAYCOMET o una autoridad.
 */
export function shortNoticeFits(reason: SuspensionReason, shortNotice: ClosureShortNotice): boolean {
  if (shortNotice === 'FRAUD') return reason === 'FRAUD';
  if (shortNotice === 'REPEATED_SERIOUS_BREACH') return reason === 'SERIOUS_BREACH';
  return reason === 'ILLEGAL_USE' || reason === 'PSP_OR_AUTHORITY';
}

/** Cuándo empieza a terminar lo que está en marcha en un cierre por KORUM: en 30 días o, si hay una de las tres excepciones, al momento. */
export const closureEffectiveAt = (now: Date, shortNotice: ClosureShortNotice | null): Date => (shortNotice ? now : addDays(now, CLOSURE_NOTICE_DAYS));

/** Las fases de una baja que siguen abiertas (una por entidad, índice único parcial). */
export const OPEN_EXIT_STATUSES = ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] as const;
export type OpenExitStatus = (typeof OPEN_EXIT_STATUSES)[number];
/** Se puede anular mientras no hayan empezado los 30 días de descarga (decisión 98). */
export const exitIsCancellable = (status: string): boolean => status === 'NOTICE' || status === 'WINDING_DOWN';

/**
 * Estados de una iniciativa en los que aún hay algo «en marcha»: puede entrar o salir dinero. Una baja no abre los 30 días mientras quede alguna (además del
 * dinero que el libro mayor aún tenga a nombre de la entidad). `BUDGETING` es un borrador: no está en marcha y no se publicará.
 */
export const RUNNING_INITIATIVE_STATUSES = ['FUNDRAISING', 'GOAL_REACHED', 'EXPIRED', 'RESIZE_VOTING', 'REFUNDING'] as const;

/**
 * Cuentas del libro mayor que, con saldo a nombre de la entidad, significan que aún queda dinero por mover. Desde el Sprint 5.20c3c (N35), también lo que KORUM
 * aún tiene que transferirle tras revisar un contracargo a su favor: la baja espera a que se lo transfiera.
 */
export const ENTITY_MONEY_ACCOUNTS = ['INITIATIVE_ESCROW', 'ORG_PAYABLE', 'ORG_ACTIVITY_FUND', 'SPONSOR_CREDIT_POOL', 'MATCHING_POOL', 'SPONSOR_ENTITY_VAT', 'ORG_REVIEW_RETURNS_PAYABLE'] as const;

/**
 * Qué puede hacer una entidad suspendida (condiciones §15.2, decisión 99): consultar todo, y además, siempre, lo imprescindible para cumplir sus obligaciones
 * y corregir la causa. **Todo lo que no esté en estas dos listas se rechaza en el servidor** mientras dure la suspensión (publicar, cambiar, firmar o mover
 * dinero): una operación nueva que solo lee se añade a `SUSPENSION_READ_ACTIONS` y una prueba revisa que todas las del código estén en alguna lista o se
 * bloqueen a propósito.
 */
export const SUSPENSION_READ_ACTIONS = [
  'panel.view',
  'panel.overview',
  'panel.medal_report',
  'initiative.list',
  'initiative.get',
  'organization.get',
  'organization.signers',
  'organization.settings_view',
  'organization.team_view',
  // Ver el código de recomendación y descargar la memoria del curso son consultas (Sprint 5.25c).
  'organization.referral_view',
  'organization.course_report_view',
  'studio.overview',
  'studio.initiative_get',
  'sponsor.list',
  'sponsor.moderation_list',
  'idea.list',
  'idea.moderation_list',
  'approvals.count',
  'support.inbox_count',
  'support.inbox_read',
  'activity_fund.read',
  'activity_fund.receipt',
  'payout.read',
  'payout.invoice_open',
  // Abrir el justificante de una campaña al 0 % (Sprint 5.18a3): es leer un documento propio, como la factura del proveedor.
  'exempt_review.evidence_open',
  'expired.read',
  'gate.admin_view',
  'gate.list',
  'gate.summary',
  'voucher.lookup',
  'achievement.list',
  'contribution.list',
  'file.read',
  'kyb.document_open',
  'tax.model182_export',
  'dossier.read',
  'audit.read',
  'entity.standing_view',
  // Abrir la factura de la entidad a un comercio (Sprint 5.16c).
  'sponsor.entity_invoice_open',
  // Descargar la factura de KORUM de una liquidación (Sprint 5.20b).
  'invoice.read',
  // El justificante de una penalización por incumplimiento (Sprint 5.20c3): un documento suyo, como una factura.
  'entity_debt.receipt',
  // El certificado de saldo cero (Sprint 5.20c3b, decisión 197): un documento suyo que dice que no debe nada a KORUM.
  'entity.zero_balance_certificate',
  // Solo del Super-Admin (no pasa por la guardia de una entidad), pero es una lectura.
  'organization.list'
] as const;

/**
 * Excepciones que sí se ejecutan durante una suspensión (condiciones §15.2): descargar sus datos (son lecturas, arriba), retirar imágenes y textos, atender las
 * peticiones de las personas sobre sus datos (contestar sus consultas), subir los documentos que se pidan, relevar a quien firma y pedir o anular la baja. Las
 * dos últimas llevan firma y son la excepción a «no puede firmar». Además, quitar una sesión de portería o anular una liquidación del Fondo aún sin firmar, que
 * solo reducen lo que puede pasar.
 */
export const SUSPENSION_EXCEPTION_ACTIONS = [
  'organization.image_remove',
  'initiative.cover_remove',
  // Quitar una foto Antes / Después, también suspendida: una familia puede pedirlo (Sprint 5.24a, `L-008`).
  'achievement.photo_remove',
  'idea.reject',
  'studio.discard',
  'support.ticket_answer',
  'support.korum_message',
  // Los adjuntos del buzón prioritario (Sprint 5.20c3d, decisión 226): lo que acredita un pago disputado se envía también suspendida, como el mensaje.
  'support.attachment_upload',
  'kyb.identity_update',
  // El domicilio fiscal es un dato del titular que se pide para enviar los documentos (Sprint 5.20b, decisión 183): se completa también suspendida, como ellos.
  'organization.fiscal_address_update',
  'kyb.document_upload',
  'kyb.submit',
  'payout.invoice_upload',
  'signer.handover_propose',
  'signer.handover_cancel',
  'signer.handover_resend',
  'signer.cosigner_invitation_correct',
  'organization.resend_invitation',
  'gate.session_revoke',
  'activity_fund.cancel',
  'entity.exit_request',
  'entity.exit_cancel',
  // Rechazar un comercio que espera moderación solo le devuelve su dinero (decisión 101).
  'sponsor.reject',
  // Retirar el agradecimiento público, entero o el nombre de un comercio, es retirar un texto (Sprint 5.16b).
  'sponsor.thanks_disable',
  'sponsor.thanks_hide',
  // Subir la factura que la entidad debe emitir a un comercio ya admitido es cumplir una obligación (Sprint 5.16c, decisión 120), como subir un documento.
  'sponsor.entity_invoice_upload',
  // Lo que las familias ya pagaron se les sigue dando (decisión 102): validar entradas, canjear vales y poner el PIN de la portería o del puesto.
  'gate.check_in',
  'gate.sync',
  'voucher.redeem',
  'gate.pin_set',
  'gate.code_rotate',
  // Pagar lo que la entidad debe a KORUM, desde su panel o pidiendo que se descuente entero de sus liquidaciones, es cumplir una obligación (Sprint 5.20c2,
  // decisiones 202 y 206): se puede también suspendida y, si la suspensión es por una deuda vencida, pagarla la levanta.
  'entity_debt.pay',
  'entity_debt.full_deduction',
  // Pagar un servicio que KORUM le pidió también es cumplir lo pedido (Sprint 5.20c4). La aportación voluntaria, con la entidad suspendida, la rechaza su propia
  // regla (`SUPPORT_SUSPENDED`), con un motivo que el panel explica.
  'korum_payment.pay',
  // Recibir o no los recordatorios de KORUM es una preferencia de la propia persona, no de la entidad (Sprint 5.25d, decisión 253): también suspendida.
  'panel.reminders',
  // Contestar «¿Cómo ha ido?» de una campaña terminada no cambia nada de la entidad ni mueve dinero (Sprint 5.26, decisión 265): también suspendida, como sus avisos.
  'panel.campaign_feedback'
] as const;

/**
 * Liquidar una campaña suspendida cuyo dinero el Super-Admin ha dejado liquidar (decisión 97, `RELEASE`; o lo gastado de una venta de vales cuyo dinero se devolvió,
 * decisión 69): estas operaciones sobre **esa** campaña vuelven a funcionar, con las firmas de siempre y solo a la cuenta verificada de la entidad.
 */
export const SUSPENSION_RELEASE_ACTIONS = ['payout.request', 'payout.sign_link', 'payout.retry'] as const;
export const isReleaseAction = (action: string): boolean => (SUSPENSION_RELEASE_ACTIONS as readonly string[]).includes(action);

/** Liquidar el Fondo de actividades de una entidad suspendida cuando el Super-Admin lo ha permitido (decisión 100), con sus firmas y solo a su cuenta verificada. */
export const SUSPENSION_FUND_RELEASE_ACTIONS = ['activity_fund.request', 'activity_fund.sign_link', 'activity_fund.retry'] as const;
export const isFundReleaseAction = (action: string): boolean => (SUSPENSION_FUND_RELEASE_ACTIONS as readonly string[]).includes(action);

/**
 * Con la entidad suspendida solo por una deuda vencida (decisión 207) se puede pedir la liquidación de una campaña o del Fondo y su enlace de firma: cada liquidación
 * descuenta primero toda la deuda que quepa, y el dinero solo llega a la entidad si esa liquidación salda la deuda y la suspensión se levanta. Reintentar también:
 * aprueba la que ya tiene sus firmas y no se llegó a aprobar (con la misma regla), y el envío de lo ya aprobado vuelve a comprobar la suspensión estricta
 * (`assertPayoutNotSuspended`, `executeFundPayout`): lo aprobado no sale hacia una entidad suspendida.
 */
export const SUSPENSION_DEBT_RELIEF_ACTIONS = ['payout.request', 'payout.sign_link', 'payout.retry', 'activity_fund.request', 'activity_fund.sign_link', 'activity_fund.retry'] as const;
export const isDebtReliefAction = (action: string): boolean => (SUSPENSION_DEBT_RELIEF_ACTIONS as readonly string[]).includes(action);

/** Operaciones cuya suspensión comprueba su propio servicio, que es quien sabe sobre qué campaña se firma (pedir un enlace de firma). */
export const SUSPENSION_SERVICE_CHECKED_ACTIONS = ['double_check.request'] as const;

const READS: ReadonlySet<string> = new Set(SUSPENSION_READ_ACTIONS);
const SERVICE_CHECKED: ReadonlySet<string> = new Set(SUSPENSION_SERVICE_CHECKED_ACTIONS);
const EXCEPTIONS: ReadonlySet<string> = new Set(SUSPENSION_EXCEPTION_ACTIONS);

export type SuspensionPolicy = 'READ' | 'EXCEPTION' | 'SERVICE' | 'BLOCKED';
/** Denegado por defecto: una operación que no se ha clasificado se trata como una escritura y se bloquea durante la suspensión. */
export const suspensionPolicyOf = (action: string): SuspensionPolicy => (READS.has(action) ? 'READ' : EXCEPTIONS.has(action) ? 'EXCEPTION' : SERVICE_CHECKED.has(action) ? 'SERVICE' : 'BLOCKED');

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Entradas validadas (Zod): la consola y el panel
// ---------------------------------------------------------------------------------------------------------------------------------------------

const orgId = z.string().trim().min(1).max(64);
const positiveId = z.coerce.number().int().positive().max(2_147_483_647);

export const FACTS_MIN = 10;
export const FACTS_MAX = 2000;

/** Plazo para corregir la causa: opcional, una fecha (AAAA-MM-DD) entre mañana y un año. */
const deadline = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .or(z.literal('').transform(() => undefined));

export const suspendSchema = z
  .object({
    organizationId: orgId,
    initiativeId: positiveId.optional().or(z.literal('').transform(() => undefined)),
    reason: z.enum(SUSPENSION_REASONS),
    facts: z.string().trim().min(FACTS_MIN).max(FACTS_MAX),
    correctionDeadline: deadline
  })
  .strict();
export type SuspendInput = z.infer<typeof suspendSchema>;

/** La fecha límite para corregir la causa: el último segundo de ese día en España (Europe/Madrid, con su horario de verano), que es como se pinta en todas partes. */
export function parseCorrectionDeadline(value: string | undefined, now: Date): Date | null | 'INVALID' {
  if (!value) return null;
  let date: Date;
  try {
    date = new Date(madridDayStart(value, 1).getTime() - 1000);
  } catch {
    return 'INVALID';
  }
  if (Number.isNaN(date.getTime()) || date.getTime() <= now.getTime() || date.getTime() > addDays(now, 366).getTime()) return 'INVALID';
  return date;
}

export const liftSuspensionSchema = z.object({ suspensionId: positiveId, note: z.string().trim().max(1000).optional() }).strict();
export const fundReleaseSchema = z.object({ suspensionId: positiveId }).strict();
export const fundsDecisionSchema = z.object({ suspensionId: positiveId, initiativeId: positiveId, choice: z.enum(['REFUND', 'RELEASE']) }).strict();
export const announceClosureSchema = z
  .object({ organizationId: orgId, shortNotice: z.enum(CLOSURE_SHORT_NOTICES).optional().or(z.literal('').transform(() => undefined)), confirm: z.literal(true) })
  .strict();
export const cancelClosureSchema = z.object({ organizationId: orgId }).strict();
/**
 * Abrir la copia bloqueada: para una reclamación, una autoridad o porque la propia entidad pide su copia (contrato de encargo §14.5). La referencia es la de un
 * expediente o escrito, sin nombres de personas (se guarda en la auditoría): letras, números y separadores (auditoría de seguridad del 5.10d, B1).
 */
export const BLOCKED_COPY_PURPOSES = ['CLAIM', 'AUTHORITY', 'ENTITY_REQUEST'] as const;
export const blockedCopySchema = z
  .object({ organizationId: orgId, purpose: z.enum(BLOCKED_COPY_PURPOSES), reference: z.string().trim().min(3).max(80).regex(/^[A-Za-z0-9 ./_-]+$/) })
  .strict();

/** Lo que forma la copia bloqueada de una entidad cerrada: su registro de actividad, sus expedientes y los datos fiscales de sus donantes. Lo demás de KORUM se ve igual. */
export const BLOCKED_COPY_ACTIONS = ['audit.read', 'dossier.read', 'tax.model182_export', 'contribution.list'] as const;
export const isBlockedCopyAction = (action: string): boolean => (BLOCKED_COPY_ACTIONS as readonly string[]).includes(action);

const countOf = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * Pedir la baja (decisiones 55 y 197). Con deuda con KORUM o con contracargos abiertos hace falta además la casilla que la reconoce (`acknowledgeDebt`), junto
 * con lo que el formulario enseñaba al marcarla (`acknowledgedDebtCents`, `acknowledgedOpenCases`). Lo que se debe lo calcula el servidor en ese momento y lo
 * enseñado solo sirve para comprobar que coincide: si cambió mientras tanto, no se pide (`BALANCE_CHANGED`), para que nunca se guarde como reconocido un
 * importe que la persona no vio. La casilla y las dos cifras van juntas o no va ninguna.
 */
export const requestExitSchema = z
  .object({ confirm: z.literal(true), acknowledgeDebt: z.literal(true).optional(), acknowledgedDebtCents: countOf.optional(), acknowledgedOpenCases: countOf.optional() })
  .strict()
  .refine((data) => (data.acknowledgeDebt === true) === (data.acknowledgedDebtCents !== undefined) && (data.acknowledgeDebt === true) === (data.acknowledgedOpenCases !== undefined));

/**
 * Lo que una entidad que se va aún tiene con KORUM (Sprint 5.20c3b, decisiones 197 y 216): sus deudas sin saldar, los contracargos abiertos en los que algo de
 * ese dinero le llegó (los únicos que se le pueden reclamar) y los pagos de deuda que aún se mueven (uno que se acaba de empezar en PAYCOMET, o lo que sobró de
 * uno y falta devolver) y los cargos por las devoluciones de una venta que aún no han nacido (una deuda que ya se sabe que llegará). La baja no abre los 30 días
 * de descarga, ni se cierra, ni se certifica el saldo cero mientras quede algo.
 */
export interface ExitBalance {
  debtCents: number;
  debts: number;
  /** La deuda pendiente más antigua: «Pedir un acuerdo» la cita en el buzón prioritario, como en Liquidaciones (Sprint 5.20c2). */
  oldestDebtId: number | null;
  openCases: number;
  openCaseCents: number;
  paymentsInFlight: number;
  /** Ventas devueltas o canceladas cuyo cargo por las devoluciones que pagó la entidad aún no ha nacido (Sprint 5.20b2). */
  chargesPending: number;
}

export const exitBalanceIsClear = (balance: ExitBalance): boolean => balance.debts === 0 && balance.openCases === 0 && balance.paymentsInFlight === 0 && balance.chargesPending === 0;
/** ¿Hace falta la casilla que reconoce la deuda al pedir la baja? Solo con deuda o con contracargos abiertos que se le puedan reclamar. */
export const exitNeedsAcknowledgement = (balance: ExitBalance): boolean => balance.debtCents > 0 || balance.openCases > 0;

export type OperationalPhase = 'OPERATIONAL' | 'OPERATIONAL_WAITING' | 'OPERATIONAL_CLEAR_SUSPENDED' | 'OPERATIONAL_CLEAR';

/**
 * En «baja operativa», qué la hace esperar (Sprint 5.20c3c, N89), para el aviso del panel, Ajustes y la ficha 360º: lo que debe o sus contracargos; sin ellos,
 * algo que aún se mueve; a 0, la suspensión de toda la entidad (una baja pedida por ella no abre los 30 días suspendida, decisión 104) o nada.
 */
export function operationalPhase(input: { needsAcknowledgement: boolean; clear: boolean; origin: string | null; entitySuspended: boolean }): OperationalPhase {
  if (input.needsAcknowledgement) return 'OPERATIONAL';
  if (!input.clear) return 'OPERATIONAL_WAITING';
  return input.origin === 'ENTITY' && input.entitySuspended ? 'OPERATIONAL_CLEAR_SUSPENDED' : 'OPERATIONAL_CLEAR';
}
/**
 * Días que una baja sin nada en marcha («baja operativa», o pasados sus 30 días de descarga) puede esperar sin una deuda ni un contracargo que lo explique antes
 * de que la consola lo vea (alerta `EXIT_WAITING`, Sprint 5.20c3c, N89): un pago de deuda que no termina, un cargo de devoluciones que no nace o dinero que no
 * se mueve.
 */
export const EXIT_WAITING_ALERT_DAYS = 7;
export const cancelExitSchema = z.object({ confirm: z.literal(true) }).strict();

/** Email general de la entidad: opcional, en minúsculas, con la misma forma que comprueba la base. */
export const generalEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .email()
  .refine((value) => value.length >= 6)
  .optional()
  .or(z.literal('').transform(() => undefined));
