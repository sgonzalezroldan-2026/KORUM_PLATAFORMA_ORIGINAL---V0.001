import { hasAcceptedConfidentiality } from '@/core/admin/console-confidentiality';
import { BLOCKED_COPY_HOURS, isBlockedCopyAction, isDebtReliefAction, isFundReleaseAction, isReleaseAction, suspensionPolicyOf } from '@/core/entity/standing-rules';
import { findBlockingSuspension, findFundBlockingSuspension, findFundRequestBlockingSuspension, findPayoutBlockingSuspension, findPayoutRequestBlockingSuspension } from './entity-standing';
import type { Prisma } from '@/generated/prisma/client';
import type { MemberRole } from '@/generated/prisma/enums';
import { isTransactionDb, type Db } from '@/lib/db';
import { reserveAttempt } from '@/lib/rate-limit';
import { TENANT_DENIED_AUDIT_RULE, TENANT_DENIED_ENTITY_RULE } from '@/lib/rate-limit-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { logServerError } from '@/lib/server-log';

/**
 * Guardia de aislamiento entre entidades (anti-IDOR), Regla 01 §4 y QA-SEC01.
 *
 * Principios:
 * - **Quién es y a qué entidades pertenece sale siempre de la sesión** (`SessionActor`, que construye la capa de
 *   autenticación del Sprint 3.2), nunca de lo que envía el cliente. El `organizationId` que llega por la URL o por un
 *   formulario es solo lo que se QUIERE consultar: la guardia comprueba que la sesión tiene derecho a ello.
 * - **Denegado por defecto:** sin membresía con un rol permitido (o sin ser Super-Admin) no se lee ni se escribe nada.
 * - **Todo intento denegado queda en `AuditLog`** (`tenant.access_denied`), y todo acceso del Super-Admin a una entidad
 *   (`superadmin.access`). Una denegación se deniega aunque falle la auditoría; un acceso del Super-Admin NO se concede
 *   si no se puede dejar constancia (falla cerrada). La escritura usa el cliente raíz: persiste aunque quien llama
 *   deshaga después su propia transacción.
 * - La auditoría guarda identificadores y una familia de navegador, nunca la IP en claro ni el `User-Agent` completo.
 */

export interface RequestMeta {
  /** HMAC de la IP (nunca la IP en claro). Se anonimiza al vencer su plazo de conservación. */
  ipHash?: string;
  userAgent?: string;
}

export interface Membership {
  organizationId: string;
  role: MemberRole;
}

export type SessionActor =
  | { kind: 'anonymous'; requestMeta?: RequestMeta }
  | {
      kind: 'user';
      userId: string;
      isSuperadmin: boolean;
      memberships: readonly Membership[];
      /** La sesión superó el segundo factor (TOTP o código de respaldo). Lo fija la capa de sesión; sin él no se firma (doble firma). */
      secondFactor?: boolean;
      requestMeta?: RequestMeta;
    }
  /** Sesión de portería abierta con el PIN de un evento: solo ve y valida **su** evento. */
  | { kind: 'gate'; gateSessionId: string; organizationId: string; initiativeId: number; requestMeta?: RequestMeta };

export type DenialReason =
  | 'ANONYMOUS'
  | 'NOT_A_MEMBER'
  | 'ROLE_NOT_ALLOWED'
  | 'GATE_SESSION_OTHER_TENANT'
  | 'GATE_SESSION_OTHER_EVENT'
  | 'GATE_SESSION_ROLE'
  | 'SUPERADMIN_EXCLUDED';

export type AccessDecision =
  | { allowed: true; via: 'MEMBER' | 'SUPERADMIN' | 'GATE_SESSION' }
  | { allowed: false; reason: DenialReason };

/** 403: la sesión no tiene derecho a esa entidad o a esa acción. */
export class TenantAccessError extends Error {
  readonly status = 403;
  readonly reason: DenialReason | 'SUPERADMIN_ONLY' | 'CONFIDENTIALITY_REQUIRED' | 'ENTITY_SUSPENDED' | 'BLOCKED_COPY';

  constructor(reason: DenialReason | 'SUPERADMIN_ONLY' | 'CONFIDENTIALITY_REQUIRED' | 'ENTITY_SUSPENDED' | 'BLOCKED_COPY') {
    super('No tienes acceso a esta entidad.');
    this.name = 'TenantAccessError';
    this.reason = reason;
  }
}

/** 404: el recurso no existe o no es de la entidad indicada (no se distingue, para no revelar que existe en otra). */
export class ResourceNotFoundError extends Error {
  readonly status = 404;

  constructor(resource: string) {
    super(`${resource} no encontrado.`);
    this.name = 'ResourceNotFoundError';
  }
}

export interface AccessTarget {
  targetType: string;
  targetId?: string | number;
}

export interface DecisionOptions {
  /** Sobre qué recurso se opera (una sesión de portería solo puede operar sobre su evento). */
  target?: AccessTarget;
  /** `false` para operaciones que ni el Super-Admin puede hacer por otra persona (p. ej. firmar una liquidación). */
  allowSuperadmin?: boolean;
}

/** Decisión pura de acceso (sin base de datos): fácil de probar y de razonar. */
export function decideTenantAccess(actor: SessionActor, organizationId: string, roles: readonly MemberRole[], options: DecisionOptions = {}): AccessDecision {
  switch (actor.kind) {
    case 'anonymous':
      return { allowed: false, reason: 'ANONYMOUS' };
    case 'gate': {
      if (actor.organizationId !== organizationId) return { allowed: false, reason: 'GATE_SESSION_OTHER_TENANT' };
      if (!roles.includes('GATEKEEPER')) return { allowed: false, reason: 'GATE_SESSION_ROLE' };
      const target = options.target;
      const ownEvent = target?.targetType === 'Initiative' && target.targetId !== undefined && Number(target.targetId) === actor.initiativeId;
      return ownEvent ? { allowed: true, via: 'GATE_SESSION' } : { allowed: false, reason: 'GATE_SESSION_OTHER_EVENT' };
    }
    case 'user': {
      if (actor.isSuperadmin) return options.allowSuperadmin === false ? { allowed: false, reason: 'SUPERADMIN_EXCLUDED' } : { allowed: true, via: 'SUPERADMIN' };
      const memberships = actor.memberships.filter((membership) => membership.organizationId === organizationId);
      if (memberships.length === 0) return { allowed: false, reason: 'NOT_A_MEMBER' };
      return memberships.some((membership) => roles.includes(membership.role)) ? { allowed: true, via: 'MEMBER' } : { allowed: false, reason: 'ROLE_NOT_ALLOWED' };
    }
  }
}

export interface GuardOptions extends AccessTarget {
  /** Roles que pueden hacer esta operación (el Super-Admin también, con registro, salvo `allowSuperadmin: false`). */
  roles: readonly MemberRole[];
  /** Nombre de la operación, p. ej. `initiative.list`. */
  action: string;
  allowSuperadmin?: boolean;
  /** Momento de la operación, para saber si la suspensión es solo por una deuda que ya ha vencido (decisión 207); por defecto, ahora. */
  now?: Date;
}

export interface AuditEntry {
  action: string;
  organizationId: string | null;
  targetType: string;
  targetId: string;
  metadata: Prisma.InputJsonObject;
}

/** Cliente (o transacción) con el que se puede escribir una fila de auditoría. */
export type AuditDb = Pick<KorumPrismaClient, 'auditLog'>;

const MAX_IDENTIFIER_LENGTH = 120;
const clip = (value: string | number): string => String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, MAX_IDENTIFIER_LENGTH);

/** Familia de navegador y sistema (`Chrome/Windows`): suficiente para investigar, sin la huella completa del `User-Agent`. */
export function coarseUserAgent(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  const browser = /Edg\//.test(userAgent) ? 'Edge' : /OPR\//.test(userAgent) ? 'Opera' : /Firefox\//.test(userAgent) ? 'Firefox' : /Chrome\//.test(userAgent) ? 'Chrome' : /Safari\//.test(userAgent) ? 'Safari' : 'Otro';
  const system = /Windows NT/.test(userAgent) ? 'Windows' : /Android/.test(userAgent) ? 'Android' : /iPhone|iPad/.test(userAgent) ? 'iOS' : /Mac OS X/.test(userAgent) ? 'macOS' : /Linux/.test(userAgent) ? 'Linux' : 'Otro';
  return `${browser}/${system}`;
}

/**
 * Escribe una fila de auditoría a nombre del actor. Con `required: true` un fallo se propaga (la operación no debe
 * continuar sin rastro); por defecto se registra en el servidor y no cambia el resultado (una denegación sigue siéndolo), salvo dentro de una transacción, donde el fallo se propaga.
 */
export async function recordAudit(db: AuditDb, actor: SessionActor, entry: AuditEntry, options: { required?: boolean } = {}): Promise<void> {
  try {
    // Una denegación se anota siempre; si pasa del tope de lo que la entidad ve, se guarda con otra acción (la consola la ve; el registro de la entidad, no).
    const overCap = entry.action === 'tenant.access_denied' && entry.organizationId !== null && !(await denialFitsCap(db, actor, entry.organizationId));
    await db.auditLog.create({
      data: {
        actorType: actor.kind === 'gate' ? 'GATE_SESSION' : 'USER',
        actorUserId: actor.kind === 'user' ? actor.userId : null,
        organizationId: entry.organizationId === null ? null : clip(entry.organizationId),
        action: overCap ? ACCESS_DENIED_OVER_CAP : entry.action,
        targetType: clip(entry.targetType),
        targetId: clip(entry.targetId),
        ipHash: actor.requestMeta?.ipHash?.slice(0, 128) ?? null,
        userAgent: coarseUserAgent(actor.requestMeta?.userAgent),
        metadataJson: entry.metadata
      }
    });
  } catch (error) {
    // Dentro de una transacción un error de base de datos la deja abortada: seguir adelante solo haría fallar lo siguiente con un «transacción abortada» que oculta la causa.
    if (options.required || isTransactionDb(db)) throw error;
    await logServerError('No se pudo escribir en AuditLog', entry.action, error);
  }
}

/**
 * Acción con la que se guarda una denegación que pasa del tope de lo que la entidad ve en su registro. Es la misma denegación, con todo su detalle; lleva
 * otro nombre para que la lista cerrada de la entidad la deje fuera sin depender de comparar un dato del detalle (una fila sin ese dato no supera la
 * comparación en la base de datos, y la entidad dejaría de ver todas las denegaciones).
 */
export const ACCESS_DENIED_OVER_CAP = 'tenant.access_denied_over_cap';

/**
 * ¿Cabe otra fila `tenant.access_denied` de este actor en lo que **la entidad ve**? (Sprint 5.8a). El acceso se deniega igual y la fila se escribe igual: lo
 * que pasa del tope se guarda como `ACCESS_DENIED_OVER_CAP` y solo lo ve la consola, para que nadie llene de ruido el registro del panel ni, llenándolo, deje de quedar rastro. Dos topes:
 * por actor (cuenta, sesión de portería o, sin sesión, red) y, para quien no pertenece a la entidad, uno común a todos, que no se esquiva cambiando de
 * cuenta ni de dirección. Un doble de prueba sin la tabla de contadores, o un fallo del contador fuera de una transacción, no impiden anotar.
 */
async function denialFitsCap(db: AuditDb, actor: SessionActor, organizationId: string): Promise<boolean> {
  if (!('rateLimit' in db)) return true;
  // Lo que se deniega al equipo de KORUM no llega al registro de la entidad (`audit-viewer.service.ts`), así que no gasta su tope ni queda aparte.
  if (actor.kind === 'user' && actor.isSuperadmin) return true;
  const limiter = db as unknown as Db;
  const entity = clip(organizationId);
  const who = actor.kind === 'user' ? `u:${actor.userId}` : actor.kind === 'gate' ? `g:${actor.gateSessionId}` : `a:${actor.requestMeta?.ipHash ?? 'unknown'}`;
  const outsider = actor.kind === 'anonymous' || (actor.kind === 'user' && !actor.memberships.some((membership) => membership.organizationId === organizationId)) || (actor.kind === 'gate' && actor.organizationId !== organizationId);
  try {
    const own = await reserveAttempt(limiter, `${TENANT_DENIED_AUDIT_RULE.prefix}${entity}:${who}`, TENANT_DENIED_AUDIT_RULE);
    // El tope común solo cuenta lo que de verdad llegaría al registro de la entidad.
    const shared = !own || !outsider || (await reserveAttempt(limiter, `${TENANT_DENIED_ENTITY_RULE.prefix}${entity}`, TENANT_DENIED_ENTITY_RULE));
    return own && shared;
  } catch (error) {
    if (isTransactionDb(db)) throw error;
    return true;
  }
}

/** Datos del actor que se guardan en la auditoría: identificadores, nunca datos personales. */
export function describeActor(actor: SessionActor): Prisma.InputJsonObject {
  if (actor.kind === 'user') return { actor: 'user', organizations: actor.memberships.map((membership) => `${membership.organizationId}:${membership.role}`) };
  if (actor.kind === 'gate') return { actor: 'gate', gateSessionId: actor.gateSessionId, organizationId: actor.organizationId, initiativeId: actor.initiativeId };
  return { actor: 'anonymous' };
}

/**
 * Comprueba que la sesión puede operar sobre `organizationId`. Si no, registra `tenant.access_denied` y lanza
 * `TenantAccessError` (403) SIN haber leído ni modificado ningún dato de esa entidad. Si es el Super-Admin, deja
 * `superadmin.access` (y si no puede dejarlo, no se concede). Se llama siempre ANTES de cualquier consulta.
 */
export async function authorizeTenant(db: KorumPrismaClient, actor: SessionActor, organizationId: string, options: GuardOptions): Promise<AccessDecision & { allowed: true }> {
  const decision = decideTenantAccess(actor, organizationId, options.roles, { target: options, allowSuperadmin: options.allowSuperadmin });
  const target = { targetType: options.targetType, targetId: String(options.targetId ?? organizationId) };

  if (!decision.allowed) {
    await recordAudit(db, actor, {
      action: 'tenant.access_denied',
      organizationId,
      ...target,
      metadata: { attempted: options.action, reason: decision.reason, requiredRoles: [...options.roles], ...describeActor(actor) }
    });
    throw new TenantAccessError(decision.reason);
  }
  if (decision.via === 'SUPERADMIN') {
    // Sin el compromiso de confidencialidad vigente, KORUM no ve los datos de ninguna entidad (decisión 94): ni páginas, ni ficheros, ni expedientes.
    await requireConsoleConfidentiality(db, actor, { organizationId, ...target, operation: options.action });
    // Una entidad cerrada deja una copia bloqueada (contrato de encargo §14.5): KORUM solo la abre para una reclamación o una autoridad, con su anotación.
    // Solo lo que forma la copia (registro, expedientes y datos fiscales): los documentos del titular o las facturas de KORUM se siguen viendo (B2).
    if (actor.kind === 'user' && isBlockedCopyAction(options.action) && !(await blockedCopyAllows(db, actor.userId, organizationId))) {
      await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, ...target, metadata: { attempted: options.action, reason: 'BLOCKED_COPY', ...describeActor(actor) } });
      throw new TenantAccessError('BLOCKED_COPY');
    }
    await recordAudit(db, actor, { action: 'superadmin.access', organizationId, ...target, metadata: { operation: options.action } }, { required: true });
  }
  // Suspensión (Sprint 5.10d, condiciones §15.2): se consulta todo, pero lo que publica, cambia, firma o mueve dinero se rechaza aquí, en el servidor, salvo las
  // excepciones de la lista cerrada. Una sola campaña suspendida solo cierra lo que se hace sobre ella.
  if (suspensionPolicyOf(options.action) === 'BLOCKED') {
    const initiativeId = options.targetType === 'Initiative' && options.targetId !== undefined ? Number(options.targetId) : null;
    const scoped = initiativeId !== null && Number.isSafeInteger(initiativeId) ? initiativeId : null;
    // Liquidar una campaña cuyo dinero KORUM ha dejado liquidar (decisión 97) vuelve a funcionar, solo sobre esa campaña.
    // Y liquidar el Fondo de actividades, si el Super-Admin lo ha permitido (decisión 100).
    // Pedir o firmar con la entidad suspendida solo por una deuda vencida (decisión 207): cada liquidación paga primero la deuda.
    const debtRelief = isDebtReliefAction(options.action);
    const blocking =
      scoped !== null && isReleaseAction(options.action)
        ? await (debtRelief ? findPayoutRequestBlockingSuspension(db, organizationId, scoped, options.now) : findPayoutBlockingSuspension(db, organizationId, scoped))
        : isFundReleaseAction(options.action)
          ? await (debtRelief ? findFundRequestBlockingSuspension(db, organizationId, options.now) : findFundBlockingSuspension(db, organizationId))
          : await findBlockingSuspension(db, organizationId, scoped);
    if (blocking) {
      await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, ...target, metadata: { attempted: options.action, reason: 'ENTITY_SUSPENDED', suspensionId: blocking.id, ...describeActor(actor) } });
      throw new TenantAccessError('ENTITY_SUSPENDED');
    }
  }
  return decision;
}

/**
 * Lo mismo para las operaciones que no pasan por `authorizeTenant` con la campaña como objetivo (guardar o publicar en el Estudio, subir su portada, completar
 * una firma, liquidar): si la entidad o esa campaña están suspendidas, se registra y se rechaza.
 */
export async function assertNotSuspended(db: Db, actor: SessionActor, organizationId: string, input: { action: string; initiativeId?: number | null; targetType: string; targetId: string }): Promise<void> {
  if (suspensionPolicyOf(input.action) !== 'BLOCKED') return;
  const blocking = await findBlockingSuspension(db, organizationId, input.initiativeId ?? null);
  if (!blocking) return;
  await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: input.targetType, targetId: input.targetId, metadata: { attempted: input.action, reason: 'ENTITY_SUSPENDED', suspensionId: blocking.id, ...describeActor(actor) } });
  throw new TenantAccessError('ENTITY_SUSPENDED');
}

/** Entidades cerradas cuya copia bloqueada no ha abierto esta persona en las últimas 24 horas: su registro de actividad no se enseña en la consola. */
export async function lockedClosedOrganizations(db: Db, userId: string, now: Date = new Date()): Promise<string[]> {
  const closed = await db.organization.findMany({ where: { archivedAt: { not: null } }, select: { id: true } });
  if (closed.length === 0) return [];
  const opened = await db.auditLog.findMany({
    where: { action: 'organization.blocked_copy_opened', actorUserId: userId, organizationId: { in: closed.map((row) => row.id) }, occurredAt: { gte: new Date(now.getTime() - BLOCKED_COPY_HOURS * 3_600_000) } },
    select: { organizationId: true }
  });
  const open = new Set(opened.map((row) => row.organizationId));
  return closed.map((row) => row.id).filter((id) => !open.has(id));
}

/** Abierta (o no cerrada) la entidad, KORUM entra como siempre; cerrada, solo quien abrió la copia bloqueada en las últimas 24 horas. */
export async function blockedCopyAllows(db: Db, userId: string, organizationId: string, now: Date = new Date()): Promise<boolean> {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { archivedAt: true } });
  if (!organization?.archivedAt) return true;
  const opened = await db.auditLog.count({
    where: { action: 'organization.blocked_copy_opened', organizationId, actorUserId: userId, occurredAt: { gte: new Date(now.getTime() - BLOCKED_COPY_HOURS * 3_600_000) } }
  });
  return opened > 0;
}

/**
 * Compromiso de confidencialidad de la consola (decisión 94, `L-059`), exigido **en el servidor** (auditoría de seguridad del 5.10c): un layout que esconde la
 * página no impide que se ejecute ni que sus datos viajen al navegador. Toda lectura o acción del Super-Admin pasa por aquí; sin la versión vigente aceptada se
 * deniega y queda en la auditoría. Solo la página del compromiso y su aceptación se libran (`withoutConfidentiality`).
 */
async function requireConsoleConfidentiality(db: KorumPrismaClient, actor: SessionActor, context: { organizationId: string | null; targetType: string; targetId: string; operation: string }): Promise<void> {
  if (actor.kind !== 'user') return;
  const account = await db.user.findUnique({ where: { id: actor.userId }, select: { consoleConfidentialityVersion: true } });
  if (account && hasAcceptedConfidentiality(account)) return;
  await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId: context.organizationId, targetType: context.targetType, targetId: context.targetId, metadata: { attempted: context.operation, reason: 'CONFIDENTIALITY_REQUIRED' } });
  throw new TenantAccessError('CONFIDENTIALITY_REQUIRED');
}

/** Operaciones exclusivas del Super-Admin (listados transversales): deniegan y registran a cualquier otra sesión. */
export async function authorizeSuperadmin(db: KorumPrismaClient, actor: SessionActor, action: string, targetType: string, options: { withoutConfidentiality?: boolean } = {}): Promise<void> {
  if (actor.kind === 'user' && actor.isSuperadmin) {
    if (!options.withoutConfidentiality) await requireConsoleConfidentiality(db, actor, { organizationId: null, targetType, targetId: '*', operation: action });
    await recordAudit(db, actor, { action: 'superadmin.access', organizationId: null, targetType, targetId: '*', metadata: { operation: action } }, { required: true });
    return;
  }
  await recordAudit(db, actor, {
    action: 'tenant.access_denied',
    organizationId: null,
    targetType,
    targetId: '*',
    metadata: { attempted: action, reason: 'SUPERADMIN_ONLY', ...describeActor(actor) }
  });
  throw new TenantAccessError('SUPERADMIN_ONLY');
}

/**
 * Lista de accesos de KORUM (`L-065`, contrato de encargo §8): cuando una vista de la consola que cruza entidades enseña los datos de **una** entidad concreta (la
 * auditoría o el negocio filtrados por ella, un expediente), además de la apertura de la consola queda un `superadmin.access` con esa entidad, para que la lista de
 * accesos filtrada por entidad lo recoja. Se llama después de comprobar que la sesión es del Super-Admin; si no se puede anotar, no se enseña nada.
 */
export async function recordKorumEntityAccess(db: KorumPrismaClient, actor: SessionActor, organizationId: string, operation: string, target: { targetType: string; targetId: string }): Promise<void> {
  if (actor.kind !== 'user' || !actor.isSuperadmin) return;
  await recordAudit(db, actor, { action: 'superadmin.access', organizationId, targetType: target.targetType, targetId: target.targetId, metadata: { operation } }, { required: true });
}

export interface ResourceProbe {
  organizationId: string;
  resourceType: string;
  resourceId: string | number;
}

/** Registra un intento de usar el identificador de un recurso de OTRA entidad (para la detección de enumeración). */
export async function recordCrossTenantAttempt(db: KorumPrismaClient, actor: SessionActor, attempt: ResourceProbe & { ownerOrganizationId: string }): Promise<void> {
  await recordAudit(db, actor, {
    action: 'tenant.resource_outside_tenant',
    organizationId: attempt.organizationId,
    targetType: attempt.resourceType,
    targetId: String(attempt.resourceId),
    // El dueño real se guarda solo como identificador interno para la investigación; nunca se devuelve al cliente.
    metadata: { ownerOrganizationId: attempt.ownerOrganizationId, ...describeActor(actor) }
  });
}

/** Registra el sondeo de un identificador que no existe: así «existe en otra entidad» y «no existe» cuestan lo mismo. */
export async function recordMissingResourceProbe(db: KorumPrismaClient, actor: SessionActor, probe: ResourceProbe): Promise<void> {
  await recordAudit(db, actor, {
    action: 'tenant.resource_not_found',
    organizationId: probe.organizationId,
    targetType: probe.resourceType,
    targetId: String(probe.resourceId),
    metadata: { ...describeActor(actor) }
  });
}
