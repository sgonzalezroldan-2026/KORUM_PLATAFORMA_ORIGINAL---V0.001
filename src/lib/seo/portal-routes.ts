import type { Locale } from '@/i18n/routing';
import { siteUrl } from './marketing-routes';

/**
 * Rutas del portal público de una entidad (Entorno 1). Son las que ya enlazan los emails (`definitions-transactions.ts`): si cambian, hay que
 * ajustar las plantillas en el mismo sprint. Sin prefijo de idioma; `localizedPath` y `absoluteUrl` lo añaden.
 */
export const portalPath = (orgSlug: string): string => `/${orgSlug}`;
export const initiativePath = (orgSlug: string, initiativeId: number): string => `/${orgSlug}/iniciativas/${initiativeId}`;
export const passPath = (orgSlug: string, passUuid: string): string => `/${orgSlug}/entrada/${passUuid}`;
/** Pago de una iniciativa (Sprint 3.4): la ficha con el checkout abierto encima, para que el enlace funcione también compartido o recargado. */
export const checkoutPath = (orgSlug: string, initiativeId: number): string => `/${orgSlug}/iniciativas/${initiativeId}/aportar`;
/** Vuelta del pago (`?pedido=&sig=`): celebración, espera de la confirmación o explicación del rechazo. */
export const checkoutResultPath = (orgSlug: string, initiativeId: number): string => `${checkoutPath(orgSlug, initiativeId)}/resultado`;
/** Página de pago simulada (`?pedido=&sig=`): solo existe con `PAYCOMET_MODE=mock`. */
export const paymentSimulatorPath = (orgSlug: string, initiativeId: number): string => `${checkoutPath(orgSlug, initiativeId)}/simulador`;
/** «Así lo consiguió {entidad}» (Sprint 5.25c, R-25): la página pública de un logro, la que se comparte para recomendar KORUM. */
export const achievementPath = (orgSlug: string, initiativeId: number): string => `/${orgSlug}/logros/${initiativeId}`;
/** Comercios amigos de la entidad (Sprint 3.5). */
export const sponsorsPath = (orgSlug: string): string => `/${orgSlug}/comercios`;
/**
 * Documentos del comercio con el mismo enlace firmado de su pedido: justificante, factura del fee, su rectificativa (si se le devolvió), el cartel del escaparate y,
 * desde el Sprint 5.16c, la factura que le emitió la entidad en publicidad (`factura-entidad`).
 */
export const SPONSOR_DOCUMENTS = ['justificante', 'factura', 'rectificativa', 'cartel', 'factura-entidad'] as const;
export type SponsorDocumentKind = (typeof SPONSOR_DOCUMENTS)[number];
/** Renovación anual de un comercio amigo (Sprint 4.2d): `?r=` con el enlace firmado del email, o `?pedido=&sig=` a la vuelta del pago. */
export const sponsorRenewalPath = (orgSlug: string): string => `/${orgSlug}/comercios/renovar`;
/** Patrocinar a un colegio con ánimo de lucro sin campaña (Sprint 5.22b, decisión 244): el formulario y, con `?pedido=&sig=`, cómo ha ido el pago. */
export const entitySponsorshipPath = (orgSlug: string): string => `/${orgSlug}/comercios/patrocinar`;
/** Recuperar una renovación pagada dos veces (Sprint 5.16c): `?d=` con el enlace del email. */
export const sponsorDuplicateRefundPath = (orgSlug: string): string => `/${orgSlug}/comercios/renovar/devolver`;
/** Baja de los emails de renovación (Sprint 5.16c, LSSI art. 21.2): `?b=` con el enlace de cada email. */
export const sponsorOptOutPath = (orgSlug: string): string => `/${orgSlug}/comercios/baja`;
/** Descarga de la factura de la entidad (`?pedido=&sig=`), sin prefijo de idioma: es una ruta de la API. */
export const SPONSOR_ENTITY_INVOICE_DOWNLOAD = '/api/comercios/factura-entidad';
/** Voto de la votación de redimensionamiento (Sprint 4.4b): `?v=` con el enlace personal del email. No se indexa ni se comparte. */
export const resizeVotePath = (orgSlug: string): string => `/${orgSlug}/votacion`;
/** Devolución de las entradas tras un cambio de fecha (Sprint 5.13): el enlace personal del aviso lleva `?d=`. */
export const eventRefundPath = (orgSlug: string): string => `/${orgSlug}/entrada/devolucion`;
export const sponsorDocumentPath = (orgSlug: string, kind: SponsorDocumentKind): string => `/${orgSlug}/comercios/documentos/${kind}`;
/** Identificador de iniciativa válido en una URL: entero positivo de hasta 9 cifras. */
export const INITIATIVE_ID_PATTERN = /^[1-9]\d{0,8}$/;
/** Mi Hucha (Sprint 3.8): de la persona, fuera del portal de una entidad. Con `?entidad=` abre el alta de la aportación mensual a esa entidad. */
export const HUCHA_PATH = '/mi-hucha';
export const huchaForOrganizationPath = (orgSlug: string): string => `${HUCHA_PATH}?${new URLSearchParams({ entidad: orgSlug }).toString()}`;
/** Vuelta del primer pago de la aportación mensual: Mi Hucha enseña si quedó activada. Solo lo ve su titular (la página exige su sesión). */
export const huchaResultPath = (order: string): string => `${HUCHA_PATH}?${new URLSearchParams({ pedido: order }).toString()}`;

/** Tarjeta social de una iniciativa (1200×630). `version` (la fecha de su última modificación) obliga a WhatsApp y Facebook a pedir una imagen nueva. */
export function ogInitiativeUrl(locale: Locale, initiativeId: number, version: number, groupSlug?: string | null): string {
  const query = new URLSearchParams({ locale, v: String(version) });
  if (groupSlug) query.set('grupo', groupSlug);
  return `${siteUrl()}/api/og/initiative/${initiativeId}?${query.toString()}`;
}

/**
 * Forma de un identificador de entidad en una URL que no pasa por el portal (la tarjeta social). Es algo más amplia que la del alta
 * (`registration-rules.ts`) para no dejar fuera entidades anteriores; lo que no la cumple responde `404` sin consultar la base de datos.
 */
export const ORG_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/**
 * Tarjeta social de la portada de una entidad (1200×630; heredado del Sprint 3.3). La comparten la portada, los logros, los comercios amigos, el
 * buzón de ideas y la ayuda. `version` es la huella de lo que se dibuja (`entityCardVersion`, solo servidor): la tarjeta no lleva cifras.
 */
export function ogEntityUrl(locale: Locale, orgSlug: string, version: string): string {
  const query = new URLSearchParams({ locale, v: version });
  return `${siteUrl()}/api/og/entity/${encodeURIComponent(orgSlug)}?${query.toString()}`;
}

/** Buzón de ideas de la entidad (Sprint 3.6). Las ideas llevan `noindex`: son propuestas de familias, no contenido de la entidad. */
export const ideasPath = (orgSlug: string): string => `/${orgSlug}/ideas`;
/** Logros conseguidos con su comparador Antes / Después (Sprint 3.6). */
export const achievementsPath = (orgSlug: string): string => `/${orgSlug}/logros`;

/** Preguntas frecuentes y soporte de la entidad (Sprint 3.9, `fview-faq`): las contesta la propia entidad o KORUM según el tema. */
export const helpPath = (orgSlug: string): string => `/${orgSlug}/ayuda`;
