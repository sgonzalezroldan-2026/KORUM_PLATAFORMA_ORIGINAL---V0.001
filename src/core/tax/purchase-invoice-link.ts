import { dataHmac, safeEqual } from '@/core/security/data-hmac';

/**
 * Enlace firmado a la factura simplificada de una compra (Sprint 5.20b, decisión 21): va dentro del email del recibo y abre el PDF de la factura de esa
 * compra con sus rectificativas, sin cuenta ni contraseña, como el pase de una entrada. Lleva solo el número de la compra y su firma, con dominio propio
 * (`purchase-invoice:v1`): no abre nada más de la compra ni de quien pagó, y una simplificada no lleva datos personales. No caduca: la factura se
 * conserva y quien compra puede volver a descargarla. Solo servidor.
 */

const TOKEN_PATTERN = /^([1-9]\d{0,9})\.([0-9a-f]{64})$/;
const DOMAIN = 'purchase-invoice:v1';

export function signPurchaseInvoiceLink(secret: string, contributionId: number): string {
  if (!Number.isSafeInteger(contributionId) || contributionId <= 0) throw new RangeError('La compra de la factura no es válida.');
  return `${contributionId}.${dataHmac(secret, DOMAIN, String(contributionId))}`;
}

export function readPurchaseInvoiceLink(secret: string, token: string): number | null {
  const match = TOKEN_PATTERN.exec(token);
  if (!match?.[1] || !match[2]) return null;
  if (!safeEqual(dataHmac(secret, DOMAIN, match[1]), match[2])) return null;
  const contributionId = Number(match[1]);
  return Number.isSafeInteger(contributionId) && contributionId <= 2_147_483_647 ? contributionId : null;
}

/** Ruta del PDF (fuera de las rutas por idioma: es una descarga). El idioma solo cambia los rótulos del documento. */
export const purchaseInvoicePath = (token: string, locale: 'es' | 'ca' | 'en') => `/api/factura?t=${encodeURIComponent(token)}&lang=${locale}`;
