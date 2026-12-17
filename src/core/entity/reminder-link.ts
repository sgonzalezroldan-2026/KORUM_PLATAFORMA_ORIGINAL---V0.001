import { dataHmac, safeEqual } from '@/core/security/data-hmac';

/**
 * Enlace de baja de los recordatorios a las entidades (Sprint 5.25d; LSSI art. 21.2). Firmado, con su propio dominio: solo sirve para que esa persona deje de
 * recibirlos (no entra en su cuenta ni enseña nada) y no caduca, porque darse de baja no puede caducar. Solo servidor.
 */

const DOMAIN = 'entity-reminders-off:v1';
const PATTERN = /^([A-Za-z0-9_-]{1,64})\.([0-9a-f]{64})$/;

export function signReminderLink(secret: string, userId: string): string {
  return `${userId}.${dataHmac(secret, DOMAIN, userId)}`;
}

export function readReminderLink(secret: string, token: string): string | null {
  const match = PATTERN.exec(token);
  if (!match?.[1] || !match[2]) return null;
  return safeEqual(dataHmac(secret, DOMAIN, match[1]), match[2]) ? match[1] : null;
}

/** Ruta de la página de baja (la dirección está reservada: ninguna entidad puede llamarse así). */
export const reminderOptOutPath = (secret: string, userId: string): string => `/recordatorios/baja?t=${encodeURIComponent(signReminderLink(secret, userId))}`;
