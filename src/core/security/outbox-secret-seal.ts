import { CRYPTO_CONTEXT, DecryptionError, openValue, sealValue, type Keyring } from './crypto';
import { OUTBOX_SECRET_FIELDS, outboxSecretFieldsOf } from './outbox-secret-fields';

/**
 * Cifrado de los campos secretos de un email mientras espera en la bandeja de salida (Sprint 5.11a, P18, `QA-SEC15`). Antes, el enlace de acceso, el código de
 * la segunda firma y los demás campos de `OUTBOX_SECRET_FIELDS` quedaban en claro en `OutboxMessage.payloadJson` hasta enviarse, y las copias de seguridad
 * los conservaban. Ahora salen del payload y van juntos, cifrados con AES-256-GCM y la clave vigente, en una sola clave (`SEALED_PAYLOAD_KEY`):
 *
 *   `{ initiativeId: 7, expiresAt: "…", "__sealed": { v: 1, d: "iv.tag.cifrado" } }`
 *
 * El contexto del cifrado ata el valor a su plantilla y a su `idempotencyKey`: copiado a otro mensaje no se descifra. Lo sella el cliente de la base al dar de
 * alta el mensaje (`src/lib/prisma.ts`) y lo abre la bandeja justo antes de componer el email (`outbox-processor.ts`). La rotación de claves no lo vuelve a
 * cifrar: un mensaje con secretos vale una hora y la clave anterior sigue en el llavero mientras dura la rotación (DECISIONES_TECNICAS §5).
 */

export const SEALED_PAYLOAD_KEY = '__sealed';

interface SealedBlock {
  v: number;
  d: string;
}

export class OutboxSealingError extends Error {
  constructor(templateKey: string | null, reason: 'NO_KEYRING' | 'UNKNOWN_MESSAGE' = 'NO_KEYRING') {
    super(
      reason === 'NO_KEYRING'
        ? `El email ${templateKey} lleva campos secretos y el cliente de la base no tiene llavero para cifrarlos: no se guarda en claro.`
        : `Se reescribe un email${templateKey ? ` ${templateKey}` : ''} con campos que pueden ser secretos sin decir su plantilla y su clave: no se guarda en claro.`
    );
    this.name = 'OutboxSealingError';
  }
}

/** Todos los campos que son secretos en alguna plantilla. */
const ANY_SECRET_FIELD: ReadonlySet<string> = new Set(Object.values(OUTBOX_SECRET_FIELDS).flat());

/** `true` si el payload lleva algún campo que es secreto en alguna plantilla: al reescribir un mensaje sin decir cuál es, no se puede saber si va en claro. */
export function mentionsAnySecretField(payload: unknown): boolean {
  return isRecord(payload) && Object.keys(payload).some((field) => ANY_SECRET_FIELD.has(field));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function sealedBlockOf(payload: Record<string, unknown>): SealedBlock | null {
  const block = payload[SEALED_PAYLOAD_KEY];
  return isRecord(block) && typeof block.v === 'number' && typeof block.d === 'string' ? { v: block.v, d: block.d } : null;
}

/** `true` si el payload lleva en claro algún campo secreto de su plantilla. */
export function hasPlainSecrets(templateKey: string, payload: unknown): boolean {
  return isRecord(payload) && outboxSecretFieldsOf(templateKey).some((field) => payload[field] !== undefined);
}

/**
 * Saca los campos secretos del payload y los guarda cifrados. Un payload sin secretos (o una plantilla sin ellos) se devuelve tal cual. Sin llavero, un payload
 * con secretos no se guarda: `OutboxSealingError`.
 */
export function sealOutboxPayload(keyring: Keyring | null, message: { templateKey: string; idempotencyKey: string; payload: unknown }): unknown {
  const { templateKey, idempotencyKey, payload } = message;
  if (!hasPlainSecrets(templateKey, payload) || !isRecord(payload)) return payload;
  if (!keyring) throw new OutboxSealingError(templateKey);
  const fields = outboxSecretFieldsOf(templateKey);
  const secrets = Object.fromEntries(fields.filter((field) => payload[field] !== undefined).map((field) => [field, payload[field]]));
  const rest = Object.fromEntries(Object.entries(payload).filter(([field]) => !fields.includes(field) && field !== SEALED_PAYLOAD_KEY));
  const { sealed, keyVersion } = sealValue(keyring, JSON.stringify(secrets), CRYPTO_CONTEXT.outboxSecrets(templateKey, idempotencyKey));
  return { ...rest, [SEALED_PAYLOAD_KEY]: { v: keyVersion, d: sealed } satisfies SealedBlock };
}

/**
 * El payload con sus secretos en claro, para componer el email. Uno sin bloque cifrado (de antes de este sprint, o sin secretos) se devuelve tal cual. Si el
 * bloque no se puede abrir (falta la clave con que se cifró, o se ha manipulado), `DecryptionError`: la bandeja lo da por fallido.
 */
export function openOutboxPayload(keyring: Keyring | null, message: { templateKey: string; idempotencyKey: string; payloadJson: unknown }): unknown {
  const { templateKey, idempotencyKey, payloadJson } = message;
  if (!isRecord(payloadJson)) return payloadJson;
  const block = sealedBlockOf(payloadJson);
  if (!block) return payloadJson;
  const context = CRYPTO_CONTEXT.outboxSecrets(templateKey, idempotencyKey);
  if (!keyring) throw new DecryptionError(context, block.v);
  const secrets: unknown = JSON.parse(openValue(keyring, block.d, block.v, context));
  if (!isRecord(secrets)) throw new DecryptionError(context, block.v);
  const rest = Object.fromEntries(Object.entries(payloadJson).filter(([field]) => field !== SEALED_PAYLOAD_KEY));
  // Solo los campos secretos de la plantilla salen del bloque: un bloque con otras claves no pisa el resto del mensaje.
  const fields = outboxSecretFieldsOf(templateKey);
  return { ...rest, ...Object.fromEntries(Object.entries(secrets).filter(([field]) => fields.includes(field))) };
}
