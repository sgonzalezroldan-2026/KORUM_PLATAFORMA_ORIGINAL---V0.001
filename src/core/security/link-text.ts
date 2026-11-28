/**
 * Direcciones y enlaces en un texto libre (auditoría de seguridad del 5.3, I3; ampliado a los datos del comercio en el 5.16b, H1). Un texto libre que viaja en un
 * email con el nombre de la plataforma, o que se publica sin moderar, no puede llevar ninguno: un cliente de correo convierte en enlace una dirección escrita, y
 * sería el camino más corto a un phishing. Se rechaza un esquema (`https:`, `//`), `www.`, un `@` y **cualquier** dominio (letras, un punto y letras: un cliente
 * de correo convierte en enlace terminaciones nuevas como `.help` o `.ai`), también con tilde o eñe («peña.es», auditoría financiera del 5.16b). Un texto como
 * `importe.Total` también se rechaza: es preferible a dejar pasar un enlace. Funciones puras: las usan el servidor y los formularios del navegador.
 */

const SCHEME_OR_MAIL = /(https?:|ftp:|\/\/|www\.|@)/i;

/** Un dominio con esa terminación: dos o más letras (con tilde o eñe), números o guiones, un punto y la terminación. Sin `\b`, que solo entiende ASCII. */
const domain = (ending: string) => new RegExp(`(?<![\\p{L}\\p{N}-])[\\p{L}\\p{N}-]{2,}\\.(?:${ending})(?![\\p{L}\\p{N}])`, 'iu');

const ANY_DOMAIN = domain('\\p{L}{2,}');

export const hasLinkOrAddress = (value: string): boolean => SCHEME_OR_MAIL.test(value) || ANY_DOMAIN.test(value);

/** Terminaciones de web habituales: en una dirección postal, «Avda.Diagonal» o «Pol.Ind.» no lo son, pero «sol.es» o «pagos.help» sí. */
const WEB_ENDINGS = 'com|es|cat|eus|gal|net|org|eu|info|biz|io|ai|app|dev|me|co|online|site|shop|store|web|link|page|club|top|xyz|help|pro|tech|live|life|blog|news|email|click';

const WEB_DOMAIN = domain(WEB_ENDINGS);

/**
 * Lo mismo para una **dirección postal** (obligatoria en el pago de un comercio, auditoría de seguridad del 5.16b, R3): sin esquemas, `//`, `www.` ni `@`, y sin un
 * dominio con una terminación de web habitual; una abreviatura con punto sin espacio («Avda.Diagonal 123», «2º.Izq») no se rechaza.
 */
export const hasLinkInAddress = (value: string): boolean => SCHEME_OR_MAIL.test(value) || WEB_DOMAIN.test(value);
