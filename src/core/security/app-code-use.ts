import type { Db } from '@/lib/db';
import { releaseAttempt, reserveAttempt } from '@/lib/rate-limit';
import { PANEL_SIGN_CODE_RULE } from '@/lib/rate-limit-rules';
import { dataHmac } from './data-hmac';

/**
 * Códigos de la aplicación de verificación ya aceptados (Sprint 5.25f, QA-SEC18). La aplicación da por bueno un código durante un minuto y medio (30 s antes y
 * después del suyo) y Better Auth no recuerda los que ya aceptó: aquí se anota cada uno, al entrar, al reautenticarse (gancho de `/two-factor/verify-totp`) o al
 * firmar una idea en el panel, para que **firmar exija un código que no se haya usado antes**. Solo se guarda un HMAC de la persona y el código, 2 minutos.
 */

const keyOf = (secret: string, userId: string, code: string) => `${PANEL_SIGN_CODE_RULE.prefix}${dataHmac(secret, 'double-check-panel-code', `${userId}:${code}`)}`;

/** Reserva el código de esta persona: `false` si ya se usó. Con una escritura condicional, dos peticiones a la vez con el mismo código no pasan las dos. */
export const reserveAppCode = (db: Db, secret: string, userId: string, code: string, now?: Date): Promise<boolean> => reserveAttempt(db, keyOf(secret, userId, code), PANEL_SIGN_CODE_RULE, now);

/** Devuelve la reserva de un código que al final no se aceptó (incorrecto o caducado): no es un código usado. */
export const releaseAppCode = (db: Db, secret: string, userId: string, code: string): Promise<void> => releaseAttempt(db, keyOf(secret, userId, code));
