import { describe, expect, it } from 'vitest';
import { createKeyring, DecryptionError } from '@/core/security/crypto';
import { outboxSecretFieldsOf, OUTBOX_SECRET_FIELDS } from '@/core/security/outbox-secret-fields';
import { hasPlainSecrets, openOutboxPayload, OutboxSealingError, SEALED_PAYLOAD_KEY, sealOutboxPayload } from '@/core/security/outbox-secret-seal';
import { scrubSecrets } from '@/services/email/outbox-secrets';
import { secretFieldsOf, TEMPLATE_CATALOG } from '@/services/email/templates/catalog';

/**
 * QA-SEC15 (Sprint 5.11a, P18): los enlaces y códigos de un solo uso de la bandeja de salida no quedan en claro en la base ni en una copia de seguridad.
 */

const keyring = createKeyring({ version: 3, key: Buffer.alloc(32, 4).toString('base64') });
const otherKeyring = createKeyring({ version: 3, key: Buffer.alloc(32, 5).toString('base64') });
const MESSAGE = { templateKey: 'doubleCheck.pending', idempotencyKey: 'double-check:payout:77:COSIGNER' };
const PAYLOAD = { initiativeId: 7, token: 'enlace-de-un-solo-uso-abcdefghijklmnop', otp: '493817', expiresAt: '2026-12-13T10:00:00.000Z' };

describe('QA-SEC15 · secretos de la bandeja de salida cifrados', () => {
  it('cifra exactamente los campos que la bandeja borra al enviar, plantilla a plantilla', () => {
    for (const [key] of TEMPLATE_CATALOG) {
      expect([...outboxSecretFieldsOf(key)].sort(), key).toEqual([...secretFieldsOf(key)].sort());
    }
    for (const key of Object.keys(OUTBOX_SECRET_FIELDS)) expect(TEMPLATE_CATALOG.has(key), key).toBe(true);
    expect(outboxSecretFieldsOf('toString')).toEqual([]);
  });

  it('saca los secretos del payload, los guarda cifrados y deja el resto igual', () => {
    const sealed = sealOutboxPayload(keyring, { ...MESSAGE, payload: PAYLOAD }) as Record<string, unknown>;
    expect(sealed).not.toHaveProperty('token');
    expect(sealed).not.toHaveProperty('otp');
    expect(sealed.initiativeId).toBe(7);
    expect(sealed.expiresAt).toBe(PAYLOAD.expiresAt);
    expect(sealed[SEALED_PAYLOAD_KEY]).toMatchObject({ v: 3 });
    const text = JSON.stringify(sealed);
    expect(text).not.toContain(PAYLOAD.token);
    expect(text).not.toContain(PAYLOAD.otp);
    expect(hasPlainSecrets(MESSAGE.templateKey, sealed)).toBe(false);
    expect(openOutboxPayload(keyring, { ...MESSAGE, payloadJson: sealed })).toEqual(PAYLOAD);
  });

  it('cada cifrado es distinto y no se puede abrir en otro mensaje, con otra plantilla ni con otra clave', () => {
    const first = sealOutboxPayload(keyring, { ...MESSAGE, payload: PAYLOAD }) as Record<string, unknown>;
    const second = sealOutboxPayload(keyring, { ...MESSAGE, payload: PAYLOAD }) as Record<string, unknown>;
    expect(first[SEALED_PAYLOAD_KEY]).not.toEqual(second[SEALED_PAYLOAD_KEY]);
    expect(() => openOutboxPayload(keyring, { ...MESSAGE, idempotencyKey: 'double-check:payout:78:COSIGNER', payloadJson: first })).toThrow(DecryptionError);
    expect(() => openOutboxPayload(keyring, { templateKey: 'auth.otp', idempotencyKey: MESSAGE.idempotencyKey, payloadJson: first })).toThrow(DecryptionError);
    expect(() => openOutboxPayload(otherKeyring, { ...MESSAGE, payloadJson: first })).toThrow(DecryptionError);
    expect(() => openOutboxPayload(null, { ...MESSAGE, payloadJson: first })).toThrow(DecryptionError);
    const block = first[SEALED_PAYLOAD_KEY] as { v: number; d: string };
    const tampered = { ...first, [SEALED_PAYLOAD_KEY]: { v: block.v, d: `${block.d.slice(0, -2)}AA` } };
    expect(() => openOutboxPayload(keyring, { ...MESSAGE, payloadJson: tampered })).toThrow();
  });

  it('sin llavero no guarda un secreto en claro; sin secretos no cifra nada', () => {
    expect(() => sealOutboxPayload(null, { ...MESSAGE, payload: PAYLOAD })).toThrow(OutboxSealingError);
    const plain = { initiativeId: 7, expiresAt: PAYLOAD.expiresAt };
    expect(sealOutboxPayload(null, { ...MESSAGE, payload: plain })).toBe(plain);
    const noSecrets = { organizationName: 'AMPA', amountCents: 2500 };
    expect(sealOutboxPayload(keyring, { templateKey: 'payout.released', idempotencyKey: 'x', payload: noSecrets })).toBe(noSecrets);
    expect(sealOutboxPayload(keyring, { ...MESSAGE, payload: null })).toBeNull();
  });

  it('un mensaje de antes, con los secretos en claro, se sigue pudiendo enviar', () => {
    expect(openOutboxPayload(keyring, { ...MESSAGE, payloadJson: PAYLOAD })).toBe(PAYLOAD);
  });

  it('al abrirlo solo salen los campos secretos de su plantilla: un bloque con otras claves no pisa el resto', () => {
    const forged = sealOutboxPayload(keyring, { templateKey: 'platform.message', idempotencyKey: MESSAGE.idempotencyKey, payload: { subject: 'Hola', message: 'Texto' } }) as Record<string, unknown>;
    // El bloque de otra plantilla no se abre en esta (el contexto lo impide); y uno de esta con un campo de más, tampoco lo deja pasar.
    expect(() => openOutboxPayload(keyring, { ...MESSAGE, payloadJson: forged })).toThrow(DecryptionError);
    const sealed = sealOutboxPayload(keyring, { ...MESSAGE, payload: { ...PAYLOAD } }) as Record<string, unknown>;
    expect(Object.keys(openOutboxPayload(keyring, { ...MESSAGE, payloadJson: sealed }) as object).sort()).toEqual(Object.keys(PAYLOAD).sort());
  });

  it('al enviarse, la bandeja borra también el bloque cifrado', () => {
    const sealed = sealOutboxPayload(keyring, { ...MESSAGE, payload: PAYLOAD });
    expect(scrubSecrets(MESSAGE.templateKey, sealed)).toEqual({ initiativeId: 7, expiresAt: PAYLOAD.expiresAt });
    expect(scrubSecrets('payout.released', { a: 1, [SEALED_PAYLOAD_KEY]: { v: 1, d: 'x' } })).toEqual({ a: 1 });
    const untouched = { a: 1 };
    expect(scrubSecrets('payout.released', untouched)).toBe(untouched);
  });
});
