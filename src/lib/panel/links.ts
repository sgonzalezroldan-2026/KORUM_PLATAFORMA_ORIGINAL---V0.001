/**
 * Enlaces de descarga del panel de la entidad: una factura de KORUM y el certificado de saldo cero, siempre con la entidad y el idioma del panel. La ruta
 * vuelve a comprobar en el servidor que quien la pide firma por esa entidad.
 */

export const panelInvoiceHref = (orgSlug: string, invoiceId: number, locale: string): string => `/api/panel/facturas/${invoiceId}?org=${encodeURIComponent(orgSlug)}&lang=${locale}`;

export const panelZeroBalanceHref = (orgSlug: string, locale: string): string => `/api/panel/saldo-cero?${new URLSearchParams({ org: orgSlug, lang: locale }).toString()}`;
