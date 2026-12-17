import type { KorumPrismaClient } from '@/lib/prisma';
import { releaseAttempt, reserveAttempt } from '@/lib/rate-limit';
import { AUTH_SECOND_FACTOR_RULE, PANEL_SIGN_ATTEMPT_RULE } from '@/lib/rate-limit-rules';
import { authorizeTenant, recordAudit, recordCrossTenantAttempt, recordMissingResourceProbe, ResourceNotFoundError, type SessionActor } from '@/repositories/tenant-guard';
import { releaseAppCode, reserveAppCode } from './app-code-use';
import { dataHmac, safeEqual } from './data-hmac';
import { revokeOpenChallenges, type SignatureTarget } from './double-check-email';
import { SIGNER_ROLES } from './double-check-evaluation';
import { signerPrecheck, signLockedTarget, suspendedForSignature, targetOrganization, type SignOutcome } from './double-check.service';
import { lockTarget } from './double-check-target';

/**
 * Firmar una idea dentro del panel (Sprint 5.25f, R-14; decisión del promotor del 2026-11-21): quien firma teclea el código de su aplicación de verificación junto
 * a la idea, sin pedir el enlace ni salir al correo. **Solo ideas** (`IDEA_APPROVAL`, que no mueve dinero): esta función no recibe otro objetivo y la base de
 * datos no deja guardar una firma de liquidación hecha así (`DoubleCheckSignature_panel_method_check`). Liberar dinero sigue con el enlace y el código del email.
 *
 * La firma sigue siendo de la persona:
 * - **su sesión ya superó el segundo factor** (si no, se rechaza antes de mirar el código, para que comprobarlo no «ascienda» esa sesión);
 * - **antes de gastar nada**, se mira que esta persona pueda firmar esta idea ahora (`signerPrecheck`) y que no pase de 10 intentos cada 10 minutos por idea;
 * - **un código por firma**, comprobado ahora por Better Auth (`verifyAppCode`, con los límites de KORUM: 10 intentos cada 15 minutos por persona y, tras 8
 *   fallos seguidos, 24 horas de bloqueo) y **sin usar**: se reserva antes de comprobarlo y queda gastado si se acepta, también el que se usó para entrar o
 *   reautenticarse (`app-code-use.ts`), aunque la aplicación lo dé por bueno durante un minuto y medio; un código caducado lo rechaza la propia comprobación;
 * - **se firma lo que se vio**: la vista entrega una marca de la idea tal como la enseñó (`panelSeenToken`), y si el texto cambió entretanto no se firma;
 * - una firma por cargo y persona, con su huella y su auditoría, por el mismo camino que la del email (`signLockedTarget`).
 */

/** Resultado de comprobar el código con Better Auth: válido; incorrecto o caducado; demasiados intentos; bloqueado 24 horas; o sin segundo factor con el que comprobarlo. */
export type AppCodeCheck = 'VALID' | 'INVALID' | 'LIMITED' | 'LOCKED' | 'NO_SECOND_FACTOR';

export interface PanelSignatureDeps {
  verifyAppCode: (code: string) => Promise<AppCodeCheck>;
  signerIpHash?: string | null;
}

export type PanelSignatureResult = SignOutcome | { status: 'INVALID_CODE' | 'CODE_REUSED' | 'SECOND_FACTOR_LOCKED' };

/** Marca de lo que el panel enseña de una idea, derivada de su huella: el navegador no recibe la huella, y con la marca no se puede firmar otra cosa. */
export const panelSeenToken = (secret: string, targetDigest: string): string => dataHmac(secret, 'double-check-panel-seen-v1', targetDigest);

const CODE_REJECTIONS: Record<Exclude<AppCodeCheck, 'VALID'>, PanelSignatureResult> = {
  INVALID: { status: 'INVALID_CODE' },
  LIMITED: { status: 'NOT_ALLOWED', reason: 'RATE_LIMITED' },
  LOCKED: { status: 'SECOND_FACTOR_LOCKED' },
  NO_SECOND_FACTOR: { status: 'NOT_ALLOWED', reason: 'TWO_FACTOR_REQUIRED' }
};

const reasonOf = (result: PanelSignatureResult): string => (result.status === 'NOT_ALLOWED' ? result.reason : result.status);

export async function signIdeaInPanel(
  db: KorumPrismaClient,
  secret: string,
  actor: SessionActor,
  organizationId: string,
  input: { ideaId: number; code: string; seen: string },
  deps: PanelSignatureDeps,
  now: Date = new Date()
): Promise<PanelSignatureResult> {
  const target: SignatureTarget = { targetType: 'IDEA_APPROVAL', ideaId: input.ideaId };
  const probe = { organizationId, resourceType: target.targetType, resourceId: input.ideaId };
  // Una entidad suspendida no firma: `authorizeTenant` lo rechaza antes de nada (la acción no está entre las que la suspensión deja pasar) y la transacción lo
  // vuelve a mirar con la idea bloqueada.
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'double_check.panel_sign', targetType: target.targetType, targetId: input.ideaId, allowSuperadmin: false });
  if (actor.kind !== 'user') return { status: 'NOT_ALLOWED', reason: 'NOT_A_SIGNER' };
  const reject = async (result: PanelSignatureResult): Promise<PanelSignatureResult> => {
    await recordAudit(db, actor, { action: 'double_check.denied', organizationId, targetType: target.targetType, targetId: String(input.ideaId), metadata: { stage: 'panel', reason: reasonOf(result), method: 'PANEL_APP_CODE' } });
    return result;
  };
  if (actor.secondFactor !== true) return reject({ status: 'NOT_ALLOWED', reason: 'TWO_FACTOR_REQUIRED' });
  const owner = await targetOrganization(db, target);
  if (owner === null) {
    await recordMissingResourceProbe(db, actor, probe);
    throw new ResourceNotFoundError(target.targetType);
  }
  if (owner !== organizationId) {
    await recordCrossTenantAttempt(db, actor, { ...probe, ownerOrganizationId: owner });
    throw new ResourceNotFoundError(target.targetType);
  }
  // Por encima del tope no se deja constancia de cada intento: el tope existe para que los intentos no llenen la auditoría.
  if (!(await reserveAttempt(db, `${PANEL_SIGN_ATTEMPT_RULE.prefix}${actor.userId}:${input.ideaId}`, PANEL_SIGN_ATTEMPT_RULE, now))) return { status: 'NOT_ALLOWED', reason: 'RATE_LIMITED' };

  // Antes de gastar el código: si esta persona no puede firmar esta idea ahora, o su texto cambió desde que se enseñó, no se firma (se vuelve a mirar al firmar).
  const precheck = await db.$transaction(async (tx): Promise<PanelSignatureResult | null> => {
    const locked = await lockTarget(tx, secret, target, now);
    const block = await signerPrecheck(tx, secret, locked, actor.userId, true);
    if (block !== null) return { status: 'NOT_ALLOWED', reason: block };
    return safeEqual(panelSeenToken(secret, locked.context.targetDigest), input.seen) ? null : { status: 'TARGET_CHANGED' };
  });
  if (precheck !== null) return reject(precheck);

  // El código se reserva antes de comprobarlo (dos peticiones a la vez con el mismo código no firman dos veces) y se devuelve si no se acepta.
  if (!(await reserveAppCode(db, secret, actor.userId, input.code, now))) return reject({ status: 'CODE_REUSED' });
  const check = await deps.verifyAppCode(input.code).catch(async (error: unknown) => {
    await releaseAppCode(db, secret, actor.userId, input.code);
    throw error;
  });
  if (check !== 'VALID') {
    await releaseAppCode(db, secret, actor.userId, input.code);
    return reject(CODE_REJECTIONS[check]);
  }
  // Un código aceptado no cuenta para el tope de intentos del segundo factor: solo lo gastan los que se prueban.
  await releaseAttempt(db, `${AUTH_SECOND_FACTOR_RULE.prefix}${actor.userId}`);

  const signerIpHash = deps.signerIpHash ?? null;
  return db.$transaction(async (tx): Promise<PanelSignatureResult> => {
    const audit = (action: string, metadata: Record<string, string | number | null>) => tx.auditLog.create({ data: { actorType: 'USER', actorUserId: actor.userId, organizationId, action, targetType: target.targetType, targetId: String(input.ideaId), ipHash: signerIpHash, metadataJson: metadata } });
    const locked = await lockTarget(tx, secret, target, now);
    if ((await suspendedForSignature(tx, organizationId, target, now)) !== null) {
      await audit('double_check.denied', { stage: 'panel', reason: 'ENTITY_SUSPENDED', method: 'PANEL_APP_CODE' });
      return { status: 'NOT_ALLOWED', reason: 'ENTITY_SUSPENDED' };
    }
    const result = await signLockedTarget(tx, secret, {
      target,
      locked,
      userId: actor.userId,
      sessionSecondFactor: true,
      expectedRole: null,
      seenDigestMatches: (digest) => safeEqual(panelSeenToken(secret, digest), input.seen),
      method: 'PANEL_APP_CODE',
      signerIpHash,
      audit,
      denialContext: { stage: 'panel', method: 'PANEL_APP_CODE' },
      now
    });
    // El enlace por email que esta persona hubiera pedido para la misma idea ya no sirve: se anula y, si aún no salió, no sale.
    if (result.status === 'SIGNED') await revokeOpenChallenges(tx, target, now, actor.userId);
    return result;
  });
}
