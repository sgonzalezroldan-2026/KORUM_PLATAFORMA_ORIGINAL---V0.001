'use server';

import { after } from 'next/server';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getKeyring } from '@/config/keyring';
import { recordConsent } from '@/core/privacy/consents';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { accountReauthIsFresh } from '@/core/security/verified-actor';
import { isLocale } from '@/i18n/routing';
import { currentRequestMeta, getAuthSession, requireVerifiedAccount } from '@/lib/auth/session';
import { passkeyProofMissing } from '@/lib/auth/passkey-hooks';
import { getPrisma } from '@/lib/prisma';
import { eraseOwnAccount, type EraseOutcome } from '@/services/account/account-privacy.service';
import { confirmEmailChange, requestEmailChange, type EmailChangeConfirmOutcome, type EmailChangeRequestOutcome } from '@/services/account/email-change.service';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPaymentProvider } from '@/services/payments/provider-factory';
import { recordForeignPasskeyAttempt } from '@/services/audit/account-probes';
import { writeAudit } from '@/services/audit/audit.service';
import { policyForUser } from '@/services/legal/legal-archive.service';

/**
 * Acciones de *Mi cuenta* (Sprint 3.7). La persona sale siempre de la sesión: ninguna acción acepta un identificador de usuario. Exportar los
 * datos es una ruta (`/api/cuenta/exportar`), porque devuelve un fichero; aquí están lo que solo cambia el estado de la cuenta.
 */

export type LoginRequired = { status: 'LOGIN_REQUIRED' };

/** ¿Hace falta pedir el código por email antes de exportar, suprimir o añadir una llave? No deja rastro: preguntar no es un intento. */
export async function accountReauthStatusAction(): Promise<{ status: 'FRESH' | 'REAUTH_REQUIRED' } | LoginRequired> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  const fresh = await accountReauthIsFresh(getPrisma(), { userId: session.userId, sessionId: session.sessionId });
  return { status: fresh ? 'FRESH' : 'REAUTH_REQUIRED' };
}

/** Retirar la huella del navegador desde *Mi cuenta*, con un clic como en el buzón: la huella se borra al momento de todos sus dispositivos. */
export async function withdrawFingerprintFromAccountAction(): Promise<{ status: 'WITHDRAWN' } | LoginRequired> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  const db = getPrisma();
  const policy = await policyForUser(db, session.userId);
  await recordConsent(db, { userId: session.userId, purpose: 'DEVICE_FINGERPRINT', granted: false, policyVersion: policy?.version ?? null, policyLocale: policy?.locale ?? null, source: 'cuenta' });
  return { status: 'WITHDRAWN' };
}

const localeInput = z.object({ locale: z.string().refine(isLocale) });

/** Idioma de la cuenta (`User.locale`): el de los emails. La página cambia de URL en el navegador; la URL sigue mandando en lo que se ve. */
export async function changeAccountLocaleAction(payload: unknown): Promise<{ status: 'SAVED' | 'INVALID' } | LoginRequired> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  const parsed = localeInput.safeParse(payload);
  if (!parsed.success || !isLocale(parsed.data.locale)) return { status: 'INVALID' };
  await getPrisma().user.update({ where: { id: session.userId }, data: { locale: parsed.data.locale } });
  return { status: 'SAVED' };
}

const eraseInput = z.object({ confirm: z.literal(true) });

/**
 * Suprimir la cuenta (QA-REG03). Exige la reautenticación de esta sesión en los últimos 10 minutos: si no la hay, se pide el código por email y
 * se vuelve a llamar. Tras suprimir, las sesiones ya no existen: el navegador solo tiene que ir a la portada.
 */
export async function eraseAccountAction(payload: unknown): Promise<EraseOutcome | { status: 'REAUTH_REQUIRED' | 'INVALID' } | LoginRequired> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  if (!eraseInput.safeParse(payload).success) return { status: 'INVALID' };
  let actor;
  try {
    actor = await requireVerifiedAccount('privacy.erasure');
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
  const db = getPrisma();
  const env = getEnv();
  return eraseOwnAccount(db, { paymentProvider: () => getPaymentProvider(db), keyring: getKeyring(), hmacSecret: env.DATA_HMAC_SECRET }, { actor });
}

const passkeyInput = z.object({ id: z.string().min(1).max(200) });

/**
 * Quitar una llave de acceso de la propia cuenta. Pide la misma prueba de identidad que añadirla (Sprint 5.24b): un móvil o un ordenador con la sesión abierta no
 * basta. Solo borra si la llave es de quien tiene la sesión: la de otra persona responde igual que una que no existe.
 */
export async function deletePasskeyAction(payload: unknown): Promise<{ status: 'DELETED' | 'NOT_FOUND' } | { status: 'REAUTH_REQUIRED'; proof: 'email' | 'second-factor' } | LoginRequired> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  const parsed = passkeyInput.safeParse(payload);
  if (!parsed.success) return { status: 'NOT_FOUND' };
  const db = getPrisma();
  const proof = await passkeyProofMissing(db, { userId: session.userId, sessionId: session.sessionId });
  if (proof) return { status: 'REAUTH_REQUIRED', proof };
  const { count } = await db.passkey.deleteMany({ where: { id: parsed.data.id, userId: session.userId } });
  if (count === 0) {
    // La llave de otra cuenta responde igual que una que no existe, pero el intento queda anotado (Sprint 5.8a), después de responder para que el
    // tiempo de respuesta no distinga un caso del otro.
    const requestMeta = await currentRequestMeta();
    const passkeyId = parsed.data.id;
    after(() => recordForeignPasskeyAttempt(db, { userId: session.userId, requestMeta }, passkeyId).then(() => undefined));
    return { status: 'NOT_FOUND' };
  }
  await writeAudit(db, { actorType: 'USER', actorUserId: session.userId, action: 'account.passkey_deleted', targetType: 'Passkey', targetId: parsed.data.id });
  return { status: 'DELETED' };
}

const emailChangeInput = z.object({ email: z.string().trim().min(3).max(254) });
const emailCodeInput = z.object({ code: z.string().trim().regex(/^\d{6}$/) });

/**
 * La identidad confirmada de esta sesión para cambiar el email, sin dejar rastro si aún no la hay (preguntarlo no es un intento): primero se mira si la sesión se
 * verificó hace poco y solo entonces se emite el actor (que sí anota un intento denegado).
 */
async function emailChangeActor() {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' as const };
  if (!(await accountReauthIsFresh(getPrisma(), { userId: session.userId, sessionId: session.sessionId }))) return { status: 'REAUTH_REQUIRED' as const };
  try {
    return { status: 'OK' as const, actor: await requireVerifiedAccount('account.email_change') };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' as const };
    throw error;
  }
}

const emailChangeDeps = () => ({ hmacSecret: getEnv().DATA_HMAC_SECRET, appUrl: getEnv().NEXT_PUBLIC_APP_URL, dispatch: (ids: readonly number[]) => dispatchOutboxSoon(getPrisma(), ids, 'outbox-after-email-change') });

/** Cambiar el email de la cuenta, paso 1 (Sprint 5.10b, `L-053`): envía un código al email nuevo. */
export async function requestEmailChangeAction(payload: unknown): Promise<EmailChangeRequestOutcome | { status: 'REAUTH_REQUIRED' | 'INVALID' } | LoginRequired> {
  const parsed = emailChangeInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  const verified = await emailChangeActor();
  if (verified.status !== 'OK') return { status: verified.status };
  return requestEmailChange(getPrisma(), emailChangeDeps(), { actor: verified.actor, newEmail: parsed.data.email });
}

/** Paso 2: con el código del email nuevo, el email cambia y todo lo que colgaba del antiguo pasa al nuevo. */
export async function confirmEmailChangeAction(payload: unknown): Promise<EmailChangeConfirmOutcome | { status: 'REAUTH_REQUIRED' | 'INVALID' } | LoginRequired> {
  const parsed = emailCodeInput.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID' };
  const verified = await emailChangeActor();
  if (verified.status !== 'OK') return { status: verified.status };
  return confirmEmailChange(getPrisma(), emailChangeDeps(), { actor: verified.actor, code: parsed.data.code });
}
