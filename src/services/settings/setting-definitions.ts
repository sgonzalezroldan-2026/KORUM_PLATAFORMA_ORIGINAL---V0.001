import { isIP } from 'node:net';
import { z } from 'zod';
import { CRAWLER_USER_AGENT, LEGAL_DOCUMENTS, LEGAL_LOCALES, LEGAL_VERSION_PATTERN, SEARCH_VERIFICATION_TOKEN, SECRET_TEXT_MAX_LENGTH, type LegalDocument, type LegalLocale } from '@/core/admin/settings-model';
import { LEGAL_KEY_PATTERN } from '@/core/legal/legal-catalog';
import { normalizeTaxId, validateTaxId } from '@/core/tax/tax-id';

/**
 * Catálogo de ajustes de `/admin/ajustes` (DECISIONES_TECNICAS §6). Cada clave tiene su validación Zod y, si la tiene, la variable de
 * respaldo que se usa mientras la consola no tenga valor. Una clave que no esté aquí no se puede leer ni guardar: así un error de
 * tecleo en la consola no crea ajustes fantasma. Los secretos van aparte (`SECRET_DEFINITIONS`) porque se guardan cifrados.
 */

const text = (max = 200) => z.string().trim().min(1).max(max);
const ipAddress = z.string().trim().refine((value) => isIP(value) !== 0, 'Debe ser una dirección IPv4 o IPv6');
/** Se guarda y se lee normalizado (`b-12345678` → `B12345678`): el NIF emisor entra tal cual en la huella, el QR y el registro de cada factura. */
const taxId = z
  .string()
  .trim()
  .refine((value) => validateTaxId(value).valid, 'NIF o CIF no válido')
  .transform((value) => normalizeTaxId(value));

const legalText = z.object({
  version: z.string().regex(LEGAL_VERSION_PATTERN, 'La versión es la fecha de publicación (AAAA-MM-DD, con «.1», «.2»… si hay varias el mismo día)'),
  status: z.enum(['BORRADOR', 'PUBLICADO']),
  markdown: z.string().min(1).max(200_000)
});

const company = z.object({
  legalName: text(),
  taxId,
  address: text(300),
  supportEmail: z.email(),
  privacyEmail: z.email(),
  /** Registro Mercantil, tomo, folio y hoja (Sprint 5.10a): sale en el aviso legal (`[[DATOS REGISTRALES]]`). Opcional: una sociedad recién constituida aún no los tiene. */
  registryData: text(300).optional()
});

const acknowledgement = z.object({ code: text(80), fingerprint: text(200), acknowledgedById: text(80), acknowledgedAt: z.iso.datetime(), note: z.string().max(1000) });

/** Un rastreador de `seo.aiCrawlers`: su nombre se valida con `CRAWLER_USER_AGENT` (se escribe tal cual en `robots.txt`). */
const crawlerRule = z.object({ userAgent: z.string().trim().regex(CRAWLER_USER_AGENT, 'Nombre de rastreador no válido (letras, cifras, punto, guion y guion bajo)'), allow: z.boolean() });
const crawlerPolicy = z
  .object({ search: z.array(crawlerRule).max(40), training: z.array(crawlerRule).max(40) })
  .refine((policy) => {
    const names = [...policy.search, ...policy.training].map((rule) => rule.userAgent.toLowerCase());
    return new Set(names).size === names.length;
  }, 'Un rastreador no puede aparecer dos veces');

export interface SettingDefinition<T> {
  schema: z.ZodType<T>;
  /** Variable de entorno de respaldo (Regla 01 §5). La consola siempre tiene prioridad. */
  envFallback?: string;
  defaultValue?: T;
  /** El valor se puede copiar a la auditoría: no es un dato personal ni un texto largo. */
  auditValue: boolean;
}

const def = <T>(schema: z.ZodType<T>, options: Omit<SettingDefinition<T>, 'schema'>): SettingDefinition<T> => ({ schema, ...options });

export const SETTING_DEFINITIONS = {
  'paycomet.merchantCode': def(text(40), { envFallback: 'PAYCOMET_MERCHANT_CODE', auditValue: true }),
  'paycomet.terminalId': def(z.string().trim().regex(/^\d{1,10}$/, 'El terminal es un número'), { envFallback: 'PAYCOMET_TERMINAL_ID', auditValue: true }),
  'paycomet.jetId': def(text(80), { auditValue: true }),
  'paycomet.serverIp': def(ipAddress, { auditValue: true }),
  'email.provider': def(z.enum(['brevo', 'smtp']), { defaultValue: 'brevo', auditValue: true }),
  // Un remitente o un «responder a» puede ser el buzón de una persona: no se copia a la auditoría (que se conserva 6 años).
  'email.fromAddress': def(z.email(), { auditValue: false }),
  'email.fromName': def(text(80), { defaultValue: 'KORUM', auditValue: true }),
  'email.replyTo': def(z.email(), { auditValue: false }),
  'email.smtp.host': def(text(253), { auditValue: true }),
  'email.smtp.port': def(z.number().int().min(1).max(65_535), { auditValue: true }),
  'invoicing.issuerNif': def(taxId, { envFallback: 'VERIFACTU_ISSUER_NIF', auditValue: true }),
  'invoicing.issuerName': def(text(), { envFallback: 'VERIFACTU_ISSUER_NAME', auditValue: true }),
  // Envío de las facturas nuevas a la AEAT (Sprint 5.23, decisión 246): apagado por defecto; encendido, cada factura nueva sale con su QR y entra en la cola.
  'invoicing.verifactuSending': def(z.enum(['OFF', 'ON']), { defaultValue: 'OFF', auditValue: true }),
  // Mi Hucha sale apagada (decisión 38, Sprint 5.15): la enciende el Super-Admin cuando Paycomet confirme los cobros mensuales.
  'hucha.mode': def(z.enum(['DISABLED', 'PLEDGE', 'REGULATED_WALLET']), { defaultValue: 'DISABLED', auditValue: true }),
  'hucha.walletProvider': def(text(60), { auditValue: true }),
  'seo.aiCrawlers': def(crawlerPolicy, { auditValue: false }),
  'seo.verification.google': def(z.string().trim().regex(SEARCH_VERIFICATION_TOKEN, 'El código de verificación solo lleva letras, cifras, guion y guion bajo (8 a 200)'), { auditValue: true }),
  'seo.verification.bing': def(z.string().trim().regex(SEARCH_VERIFICATION_TOKEN, 'El código de verificación solo lleva letras, cifras, guion y guion bajo (8 a 200)'), { auditValue: true }),
  'platform.company': def(company, { auditValue: false }),
  // `privacy.policyVersion` ya no existe (Sprint 5.10a): la versión de la política que guarda cada consentimiento sale del archivo de textos legales.
  'pricing.acknowledgements': def(z.array(acknowledgement), { defaultValue: [], auditValue: false })
} satisfies Record<string, SettingDefinition<unknown>>;

export { LEGAL_DOCUMENTS, LEGAL_LOCALES };
export type { LegalDocument, LegalLocale };
export type LegalText = z.infer<typeof legalText>;

/** Límites de intentos editables (`limits.gatePinMaxFailures`, `limits.otpMaxAttempts`…). Enteros positivos, nunca 0: un 0 bloquearía el servicio. */
const LIMIT_KEY = /^limits\.[a-z][A-Za-z0-9]{2,60}$/;
const LEGAL_KEY = LEGAL_KEY_PATTERN;

type ExactSettingKey = keyof typeof SETTING_DEFINITIONS;
export type LegalSettingKey = `legal.${LegalDocument}.${LegalLocale}`;
export type LimitSettingKey = `limits.${string}`;
export type SettingKey = ExactSettingKey | LegalSettingKey | LimitSettingKey;
export type SettingValue<K extends SettingKey> = K extends ExactSettingKey
  ? z.infer<(typeof SETTING_DEFINITIONS)[K]['schema']>
  : K extends LegalSettingKey
    ? LegalText
    : number;

const LIMIT_DEFINITION = def(z.number().int().min(1).max(1_000_000), { auditValue: true });
const LEGAL_DEFINITION = def(legalText, { auditValue: false });

export class UnknownSettingError extends Error {
  constructor(readonly key: string) {
    super(`El ajuste «${key}» no existe en el catálogo de la consola`);
    this.name = 'UnknownSettingError';
  }
}

export function settingDefinition(key: string): SettingDefinition<unknown> {
  if (Object.hasOwn(SETTING_DEFINITIONS, key)) return SETTING_DEFINITIONS[key as ExactSettingKey] as SettingDefinition<unknown>;
  if (LEGAL_KEY.test(key)) return LEGAL_DEFINITION as SettingDefinition<unknown>;
  if (LIMIT_KEY.test(key)) return LIMIT_DEFINITION as SettingDefinition<unknown>;
  throw new UnknownSettingError(key);
}

/** Secretos de la consola: se guardan cifrados en `PlatformSecret` y nunca se devuelven completos a la pantalla. */
export const SECRET_DEFINITIONS = {
  'paycomet.apiKey': { envFallback: 'PAYCOMET_API_KEY', minLength: 16 },
  'paycomet.webhookSecret': { envFallback: 'PAYCOMET_WEBHOOK_SECRET', minLength: 8 },
  'email.apiKey': { envFallback: 'EMAIL_API_KEY', minLength: 16 },
  'email.smtp.password': { minLength: 8 },
  // Certificado electrónico de la sociedad para la AEAT (Sprint 5.23, decisión 248): el .p12 en base64 (de 1 a ~13 KB) y su contraseña.
  // Se guarda sin los espacios ni los saltos de línea de dentro (`base64` y `certutil -encode` lo parten en líneas), igual que se lee de la variable de respaldo.
  'invoicing.aeatCertificate': { envFallback: 'VERIFACTU_CERT_P12_BASE64', minLength: 100, maxLength: 20_000, noHint: true, compact: true, pattern: /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, patternMessage: 'El certificado va en base64 (el fichero .p12 o .pfx)' },
  // La contraseña del .p12 se guarda tal cual: un espacio al principio o al final forma parte de ella.
  'invoicing.aeatCertificatePassword': { envFallback: 'VERIFACTU_CERT_PASSWORD', minLength: 1, noHint: true, trim: false },
  'hucha.walletApiKey': { minLength: 16 },
  // IndexNow exige 8 a 128 letras, cifras o guiones: la clave se publica tal cual en `/indexnow-key.txt` (Sprint 5.5b).
  'seo.indexNowKey': { minLength: 8, pattern: /^[A-Za-z0-9-]{8,128}$/, patternMessage: 'La clave de IndexNow lleva de 8 a 128 letras, cifras o guiones' }
} as const satisfies Record<string, SecretDefinition>;

/** Longitud máxima de un secreto si su definición no dice otra: la misma que deja escribir el campo de la consola. */
export const DEFAULT_SECRET_MAX_LENGTH = SECRET_TEXT_MAX_LENGTH;

export interface SecretDefinition {
  envFallback?: string;
  minLength: number;
  /** Por defecto, `DEFAULT_SECRET_MAX_LENGTH`; un certificado en base64 es más largo. */
  maxLength?: number;
  /** Sin los cuatro últimos caracteres en la consola: el final de un certificado no dice nada y el de una contraseña corta la descubriría a medias. */
  noHint?: boolean;
  /** Formato obligatorio, si el proveedor lo fija. */
  pattern?: RegExp;
  patternMessage?: string;
  /** `false`: se guarda sin quitar los espacios de los extremos (una contraseña puede llevarlos). Por defecto se quitan. */
  trim?: boolean;
  /** Sin ningún espacio ni salto de línea, tampoco dentro (un base64 partido en líneas). */
  compact?: boolean;
}

export type SecretKey = keyof typeof SECRET_DEFINITIONS;

export function secretDefinition(key: string): SecretDefinition {
  if (!Object.hasOwn(SECRET_DEFINITIONS, key)) throw new UnknownSettingError(key);
  return SECRET_DEFINITIONS[key as SecretKey];
}

/** El secreto como se guarda: sin espacios en los extremos (salvo `trim: false`) y, con `compact`, sin ninguno. */
export function normalizeSecret(definition: SecretDefinition, value: string): string {
  if (definition.compact) return value.replace(/\s+/g, '');
  return definition.trim === false ? value : value.trim();
}

/**
 * La variable de respaldo de un secreto, con la misma regla con que se guarda en la consola, o `undefined` si no hay. La usan quien lo lee y quien comprueba si
 * está configurado, para que nunca discrepen (una contraseña de solo espacios es una contraseña).
 */
export function secretFromEnv(definition: SecretDefinition, fallbacks: Readonly<Record<string, string | undefined>>): string | undefined {
  const raw = definition.envFallback ? fallbacks[definition.envFallback] : undefined;
  const value = raw === undefined ? undefined : normalizeSecret(definition, raw);
  return value ? value : undefined;
}

/**
 * Tope del cuerpo de la petición que guarda un secreto: el del secreto más largo, con sitio para los saltos de línea de un base64 partido. El de cada secreto lo
 * vuelve a mirar `updateSecret`, ya normalizado.
 */
export const SECRET_PAYLOAD_MAX_LENGTH = 2 * Math.max(DEFAULT_SECRET_MAX_LENGTH, ...Object.values(SECRET_DEFINITIONS as Record<string, SecretDefinition>).map((definition) => definition.maxLength ?? 0));

export const isSecretKey = (key: string): key is SecretKey => Object.hasOwn(SECRET_DEFINITIONS, key);
