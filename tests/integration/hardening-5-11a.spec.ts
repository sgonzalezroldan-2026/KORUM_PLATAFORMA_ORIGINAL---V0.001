import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { inRanges, mergeRanges, toRanges } from '@/core/audit/seq-ranges';
import { REPORTED_BREAKS_KEY, sealAuditChain, VERIFY_CURSOR_KEY, checkAuditChain } from '@/services/audit/audit-chain.service';
import { OutboxSealingError, SEALED_PAYLOAD_KEY } from '@/core/security/outbox-secret-seal';
import { createPrismaClient, type KorumPrismaClient } from '@/lib/prisma';
import type { Db } from '@/lib/db';
import { REQUEST_ID_PATTERN } from '@/lib/request-id';
import type { EmailMessage, EmailProvider, EmailSendResult } from '@/services/email/email-provider';
import { dispatchOutbox, type OutboxDeps } from '@/services/email/outbox-processor';
import { inject } from 'vitest';
import { createTestClient, table, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId } from './test-database';
import { TEST_SCHEMA } from './test-schema';

/**
 * Sprint 5.11a · Endurecimiento (P18). QA-SEC15: los secretos de la bandeja de salida no quedan en claro en la base (ni, por tanto, en una copia). QA-SEC16:
 * la auditoría lleva el identificador de la petición y la conciliación diaria sella su cadena de huellas, ve una fila cambiada o borrada y abre la alerta.
 */

let db: KorumPrismaClient;
const DAY = 86_400_000;

beforeAll(() => {
  db = createTestClient();
});
afterAll(async () => {
  await db.$disconnect();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('next/headers');
  vi.doUnmock('next/dist/server/app-render/work-unit-async-storage.external');
});

class FakeProvider implements EmailProvider {
  readonly name = 'fake';
  readonly sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<EmailSendResult> {
    this.sent.push(message);
    return { providerMessageId: `fake-${this.sent.length}` };
  }
}

const deps = (provider: EmailProvider, withKeyring = true): OutboxDeps => ({
  ...(withKeyring ? { keyring: () => TEST_KEYRING } : {}),
  provider: async () => provider,
  sender: async () => ({ fromAddress: 'no-responder@korum.test', fromName: 'KORUM' }),
  appUrl: () => 'https://korum.test',
  qrSecret: () => 'integration-qr-hmac-secret-0123456789ab'
});

const rawPayload = async (id: number): Promise<string> => {
  const rows = await db.$queryRawUnsafe<Array<{ payload: string }>>(`SELECT "payloadJson"::text AS payload FROM ${table('OutboxMessage')} WHERE id = $1`, id);
  return rows[0]!.payload;
};

describe('QA-SEC15 · secretos de la bandeja de salida', () => {
  it('el código se guarda cifrado, se envía en claro y al enviarse desaparece también el cifrado', async () => {
    const code = '48213957';
    const message = await db.outboxMessage.create({ data: { idempotencyKey: uniqueId('otp'), templateKey: 'auth.otp', toAddress: 'familia@pruebas.example', payloadJson: { code, minutes: 10 } } });
    const stored = await rawPayload(message.id);
    expect(stored).not.toContain(code);
    expect(stored).toContain(SEALED_PAYLOAD_KEY);

    const provider = new FakeProvider();
    const result = await dispatchOutbox(db, deps(provider), { now: new Date(), limit: 5, ids: [message.id] });
    expect(result.sent).toBe(1);
    expect(provider.sent[0]!.text).toContain(code);
    const after = await rawPayload(message.id);
    expect(after).not.toContain(SEALED_PAYLOAD_KEY);
    expect(JSON.parse(after)).toEqual({ minutes: 10 });
  });

  it('también dentro de una transacción, en altas múltiples, en un upsert y al reescribir el mensaje', async () => {
    const keys = [uniqueId('inv'), uniqueId('inv')];
    const url = 'https://korum.test/invitacion?token=secreto-de-un-solo-uso-abcdefghijklmnop';
    await db.$transaction(async (tx) => {
      await tx.outboxMessage.createMany({ data: keys.map((idempotencyKey) => ({ idempotencyKey, templateKey: 'auth.invitation', toAddress: 'nueva@pruebas.example', payloadJson: { url, hours: 72, organizationName: 'AMPA', roleLabel: null } })) });
    });
    const upsertKey = uniqueId('otp');
    const upserted = await db.outboxMessage.upsert({ where: { idempotencyKey: upsertKey }, create: { idempotencyKey: upsertKey, templateKey: 'auth.otp', toAddress: 'a@pruebas.example', payloadJson: { code: '111111', minutes: 10 } }, update: {} });
    await db.outboxMessage.upsert({ where: { idempotencyKey: upsertKey }, create: { idempotencyKey: upsertKey, templateKey: 'auth.otp', toAddress: 'a@pruebas.example', payloadJson: { code: '111111', minutes: 10 } }, update: { templateKey: 'auth.otp', payloadJson: { code: '222222', minutes: 10 } } });
    // Reescribir el payload sin decir de qué mensaje es (su plantilla y su clave): no se guarda, ni en claro ni sin cifrar.
    await expect(db.outboxMessage.update({ where: { id: upserted.id }, data: { payloadJson: { code: '333333', minutes: 10 } } })).rejects.toBeInstanceOf(OutboxSealingError);
    await expect(db.outboxMessage.updateMany({ where: { id: upserted.id }, data: { templateKey: 'auth.otp', payloadJson: { code: '333333', minutes: 10 } } })).rejects.toBeInstanceOf(OutboxSealingError);
    await db.outboxMessage.updateMany({ where: { id: upserted.id }, data: { status: 'CANCELLED', payloadJson: {} } });
    await db.outboxMessage.update({ where: { id: upserted.id }, data: { status: 'PENDING', templateKey: 'auth.otp', payloadJson: { minutes: 10 } } });
    const rows = await db.$queryRawUnsafe<Array<{ payload: string }>>(`SELECT "payloadJson"::text AS payload FROM ${table('OutboxMessage')} WHERE "idempotencyKey" = ANY($1::text[])`, keys);
    expect(rows).toHaveLength(2);
    expect(await rawPayload(upserted.id)).toBe('{"minutes": 10}');
    for (const { payload } of rows) {
      expect(payload).toContain(SEALED_PAYLOAD_KEY);
      expect(payload).not.toMatch(/secreto-de-un-solo-uso|111111|222222|333333/);
    }
  });

  it('un cliente sin llavero no guarda un secreto en claro, y uno que no se puede abrir falla sin reintentos', async () => {
    const bare = createPrismaClient({ connectionString: inject('testDatabaseUrl'), schema: TEST_SCHEMA, maxConnections: 1 });
    try {
      await expect(bare.outboxMessage.create({ data: { idempotencyKey: uniqueId('otp'), templateKey: 'auth.otp', toAddress: 'x@pruebas.example', payloadJson: { code: '123456', minutes: 10 } } })).rejects.toBeInstanceOf(OutboxSealingError);
    } finally {
      await bare.$disconnect();
    }
    const message = await db.outboxMessage.create({ data: { idempotencyKey: uniqueId('otp'), templateKey: 'auth.otp', toAddress: 'x@pruebas.example', payloadJson: { code: '654321', minutes: 10 } } });
    const provider = new FakeProvider();
    const result = await dispatchOutbox(db, deps(provider, false), { now: new Date(), limit: 5, ids: [message.id] });
    expect(result).toMatchObject({ sent: 0, failed: 1, retried: 0 });
    const row = await db.outboxMessage.findUniqueOrThrow({ where: { id: message.id } });
    expect(row.status).toBe('FAILED');
    expect(JSON.stringify(row.payloadJson)).not.toContain(SEALED_PAYLOAD_KEY);
  });
});

const ROLLBACK = new Error('rollback de la prueba');
/** La cadena es de toda la base: cada prueba que la sella o la rompe va en una transacción que se deshace al final. */
async function inRollback(fn: (tx: Db) => Promise<void>): Promise<void> {
  await expect(
    db.$transaction(
      async (tx) => {
        await fn(tx as unknown as Db);
        throw ROLLBACK;
      },
      { timeout: 240_000, maxWait: 60_000 }
    )
  ).rejects.toBe(ROLLBACK);
}

/** Una sentencia que la base debe rechazar, dentro de la transacción de la prueba sin abortarla (con un punto de guardado). */
async function rejectedIn(tx: Db, sql: string, pattern: RegExp): Promise<void> {
  await tx.$executeRawUnsafe('SAVEPOINT rechazo');
  await expect(tx.$executeRawUnsafe(sql)).rejects.toThrow(pattern);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rechazo');
}

const audit = (tx: Db, data: { action: string; occurredAt?: Date; actorUserId?: string | null; targetType?: string; targetId?: string; ipHash?: string | null; userAgent?: string | null; metadataJson?: object }) =>
  tx.auditLog.create({ data: { actorType: 'USER', targetType: 'Initiative', targetId: '1', ...data } });

describe('QA-SEC16 · identificador de la petición y cadena de la auditoría', () => {
  it('la auditoría guarda el identificador de la petición en curso; fuera de una, ninguno', async () => {
    const outside = await db.auditLog.create({ data: { actorType: 'SYSTEM', action: 'test.request_id', targetType: 'Test', targetId: uniqueId('t') } });
    expect(outside.requestId).toBeNull();
    const request = new Headers({ 'x-request-id': 'cabecera-de-quien-llama' });
    vi.doMock('next/headers', () => ({ headers: async () => request }));
    vi.doMock('next/dist/server/app-render/work-unit-async-storage.external', () => ({ workUnitAsyncStorage: { getStore: () => ({ type: 'request' }) } }));
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const first = await db.auditLog.create({ data: { actorType: 'SYSTEM', action: 'test.request_id', targetType: 'Test', targetId: uniqueId('t') } });
    const second = await db.$transaction(async (tx) => tx.auditLog.create({ data: { actorType: 'SYSTEM', action: 'test.request_id', targetType: 'Test', targetId: uniqueId('t') } }));
    expect(first.requestId).toMatch(REQUEST_ID_PATTERN);
    expect(second.requestId).toBe(first.requestId);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('AuditLog')} SET "requestId" = 'otro' WHERE id = ${first.id}`)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });

  it('la base no deja dar de alta una fila ya sellada ni sellarla dos veces', async () => {
    await expect(db.$executeRawUnsafe(`INSERT INTO ${table('AuditLog')} ("actorType", "action", "targetType", "targetId", "chainSeq") VALUES ('SYSTEM', 'test.forged', 'Test', 'x', 999999)`)).rejects.toThrow(/KORUM_AUDIT_CHAIN/);
    await inRollback(async (tx) => {
      const row = await audit(tx, { action: 'test.chain_seal_once', ipHash: 'h'.repeat(64), userAgent: 'Navegador' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, new Date());
      const sealed = await tx.auditLog.findUniqueOrThrow({ where: { id: row.id } });
      expect(sealed.chainSeq).not.toBeNull();
      await rejectedIn(tx, `UPDATE ${table('AuditLog')} SET "chainHash" = '${'0'.repeat(64)}' WHERE id = ${row.id}`, /KORUM_IMMUTABLE/);
      // La sal de la persona solo se borra con 12 meses; la de la red, solo al vaciar la IP y el navegador.
      await rejectedIn(tx, `UPDATE ${table('AuditLog')} SET "personNonce" = NULL WHERE id = ${row.id}`, /KORUM_IMMUTABLE/);
      await rejectedIn(tx, `UPDATE ${table('AuditLog')} SET "networkNonce" = NULL WHERE id = ${row.id}`, /KORUM_IMMUTABLE/);
      await rejectedIn(tx, `UPDATE ${table('AuditLog')} SET "personNonce" = '${'a'.repeat(32)}' WHERE id = ${row.id}`, /KORUM_IMMUTABLE/);
      // Vaciar la IP y el navegador, con su sal o sin ella, solo con 12 meses: en una fila de hoy, no (así nadie borra en silencio desde dónde se actuó).
      await rejectedIn(tx, `UPDATE ${table('AuditLog')} SET "ipHash" = NULL, "userAgent" = NULL, "networkNonce" = NULL WHERE id = ${row.id}`, /KORUM_IMMUTABLE/);
      await rejectedIn(tx, `UPDATE ${table('AuditLog')} SET "ipHash" = NULL, "userAgent" = NULL WHERE id = ${row.id}`, /KORUM_IMMUTABLE/);
    });
  });

  it('se ve que alguien borró las últimas filas, una lista de avisados tocada no silencia nada y la alerta abierta suma lo nuevo', async () => {
    expect(toRanges([5, 3, 4, 9, 4])).toEqual([[3, 5], [9, 9]]);
    expect(mergeRanges([[3, 5], [9, 9]], [[6, 7], [20, 21]])).toEqual([[3, 7], [9, 9], [20, 21]]);
    expect([inRanges([[3, 5]], 4), inRanges([[3, 5]], 6)]).toEqual([true, false]);
    await inRollback(async (tx) => {
      const now = new Date();
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      // El tope de filas de una ejecución que no es múltiplo del tramo también deja dicho que queda algo por sellar.
      for (let index = 0; index < 4; index += 1) await audit(tx, { action: 'test.chain_cap' });
      expect(await sealAuditChain(tx, TEST_HMAC_SECRET, now, { maxRows: 3 })).toMatchObject({ sealed: 3, hasMore: true });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).problems).toBe(0);

      // Quien borra las dos últimas filas: la cadena, sin ellas, cuadra sola; el último eslabón firmado no está.
      const tail = await tx.auditLog.findMany({ where: { chainSeq: { not: null } }, orderBy: { chainSeq: 'desc' }, take: 2, select: { id: true, chainSeq: true } });
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`DELETE FROM ${table('AuditLog')} WHERE id IN (${tail.map((row) => row.id).join(', ')})`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      // Entretanto se escribe otra fila: el sellado no le da ninguno de los números borrados, que quedan como huecos.
      const afterTruncation = await audit(tx, { action: 'test.chain_after_truncation' });
      const truncated = await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      expect(truncated.newProblems).toBe(2);
      expect((await tx.auditLog.findUniqueOrThrow({ where: { id: afterTruncation.id } })).chainSeq).toBe(tail[0]!.chainSeq! + 1);
      const alert = await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:TAMPERED' } });
      expect(alert.detailJson).toMatchObject({ kind: 'TAMPERED', rows: 2, missing: 2, firstSeq: tail[1]!.chainSeq });
      expect(alert).toMatchObject({ targetType: 'AuditLogChainSeq', targetId: String(tail[1]!.chainSeq) });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBe(0);

      // Con la alerta aún abierta, una fila cambiada se suma a lo que ya decía: no se pierde lo anterior.
      const changed = await audit(tx, { action: 'test.chain_merge' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`UPDATE ${table('AuditLog')} SET "action" = 'test.chain_merged' WHERE id = ${changed.id}`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBe(1);
      expect((await tx.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).detailJson).toMatchObject({ rows: 3, changed: 1, missing: 2, firstSeq: tail[1]!.chainSeq });

      // Quien escribe en la base sin el secreto amplía la lista de lo ya avisado para tapar lo que va a tocar: sin su firma no vale y se vuelve a avisar.
      await tx.opsAlert.update({ where: { id: alert.id }, data: { status: 'RESOLVED', resolvedAt: now } });
      await tx.platformSetting.update({ where: { key: REPORTED_BREAKS_KEY }, data: { valueJson: { ranges: [[1, 1_000_000]], mac: 'f'.repeat(64) } } });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBeGreaterThanOrEqual(1);
      expect((await tx.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).status).toBe('OPEN');
    });
  });

  it('la conciliación sella, la purga legítima sigue cuadrando, y una fila cambiada o borrada abre la alerta una sola vez', async () => {
    await inRollback(async (tx) => {
      const now = new Date();
      const old = new Date(now.getTime() - 400 * DAY);
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      const network = await audit(tx, { action: 'test.chain_network', occurredAt: old, ipHash: 'h'.repeat(64), userAgent: 'Navegador' });
      // Una traza de seguridad: su persona se desvincula a los 12 meses (el resto de la auditoría la guarda 6 ejercicios).
      const person = await audit(tx, { action: 'tenant.access_denied', occurredAt: old, actorUserId: 'user-chain', targetType: 'User', targetId: 'user-chain', metadataJson: { by: 'user-chain', amountCents: 500 } });
      const victim = await audit(tx, { action: 'test.chain_victim' });
      const gone = await audit(tx, { action: 'test.chain_gone' });
      // Una fila detrás: borrar la última no deja hueco en la base (para eso la conciliación deja la cabeza de la cadena en el registro del servidor).
      await audit(tx, { action: 'test.chain_after' });

      const first = await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      expect(first.problems).toBe(0);
      expect(first.sealed).toBeGreaterThanOrEqual(4);
      expect(await tx.auditLog.count({ where: { chainSeq: null } })).toBe(0);

      // La purga de siempre (12 meses), con sus sales: la cadena sigue cuadrando.
      await tx.auditLog.updateMany({ where: { id: network.id }, data: { ipHash: null, userAgent: null, networkNonce: null } });
      await tx.auditLog.update({ where: { id: person.id }, data: { actorUserId: null, targetId: 'desvinculado', metadataJson: { amountCents: 500 }, personNonce: null } });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).problems).toBe(0);

      // Quien entra en la base saltándose sus guardas cambia una fila y borra otra.
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`UPDATE ${table('AuditLog')} SET "metadataJson" = '{"amountCents": 1}' WHERE id = ${victim.id}`);
      await tx.$executeRawUnsafe(`DELETE FROM ${table('AuditLog')} WHERE id = ${gone.id}`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      const victimSeq = (await tx.auditLog.findUniqueOrThrow({ where: { id: victim.id } })).chainSeq!;

      const broken = await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      // La fila cambiada, el número que falta y la fila siguiente, cuyo eslabón ya no encaja con el anterior que queda.
      expect(broken.newProblems).toBe(3);
      const alert = await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:TAMPERED' } });
      expect(alert).toMatchObject({ type: 'AUDIT_CHAIN_BROKEN', severity: 'CRITICAL', status: 'OPEN' });
      expect(alert.detailJson).toMatchObject({ kind: 'TAMPERED', rows: 3, changed: 2, missing: 1, firstSeq: victimSeq });

      // La cierra una persona tras investigarla: las mismas filas no la vuelven a abrir; una nueva, sí.
      await tx.opsAlert.update({ where: { id: alert.id }, data: { status: 'RESOLVED', resolvedAt: now } });
      const again = await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      expect(again).toMatchObject({ problems: 3, newProblems: 0 });
      expect((await tx.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).status).toBe('RESOLVED');
      const later = await audit(tx, { action: 'test.chain_later' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`UPDATE ${table('AuditLog')} SET "action" = 'test.chain_changed' WHERE id = ${later.id}`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBe(1);
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'OPEN', detailJson: expect.objectContaining({ rows: 1, changed: 1 }) });

      // Con otro secreto (quien solo tiene la base y rehace la cadena), nada cuadra.
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      expect((await checkAuditChain(tx, 'otro-secreto-de-al-menos-treinta-y-dos-caracteres', now)).problems).toBeGreaterThanOrEqual(4);
    });
  });

  it('un sello con un número que no toca no entra; y si entra saltándose la base, la cadena se comprueba igual y la conciliación termina', async () => {
    const seal = (seq: number) =>
      `UPDATE ${table('AuditLog')} SET "chainSeq" = ${seq}, "chainHash" = '${'a'.repeat(64)}', "personDigest" = '${'b'.repeat(64)}', "networkDigest" = '${'c'.repeat(64)}', "personNonce" = '${'d'.repeat(32)}', "networkNonce" = '${'e'.repeat(32)}', "sealedAt" = now() WHERE "chainSeq" IS NULL AND "action" = 'test.chain_forged'`;
    await inRollback(async (tx) => {
      const now = new Date();
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      await audit(tx, { action: 'test.chain_base' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      const last = (await tx.auditLog.findFirstOrThrow({ where: { chainSeq: { not: null } }, orderBy: { chainSeq: 'desc' } })).chainSeq!;
      await audit(tx, { action: 'test.chain_forged' });
      // Con el rol de la aplicación, sin saltarse la base: ni un número enorme, ni uno por debajo del último, ni un salto de más de un millón.
      await rejectedIn(tx, seal(2_147_483_647), /KORUM_IMMUTABLE/);
      await rejectedIn(tx, seal(last), /KORUM_IMMUTABLE/);
      await rejectedIn(tx, seal(last + 1_000_001), /KORUM_IMMUTABLE/);

      // Quien se salta la base sella una fila con el mayor número posible: el sellado ya no puede seguir, pero la comprobación se hace y abre la alerta.
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(seal(2_147_483_647));
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      await audit(tx, { action: 'test.chain_waiting' });
      const check = await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      expect(check.newProblems).toBeGreaterThanOrEqual(2);
      const alert = await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:TAMPERED' } });
      // El hueco hasta ese número es un solo hallazgo, que cuenta todos los números que faltan.
      expect(alert.detailJson).toMatchObject({ kind: 'TAMPERED', missing: 2_147_483_647 - last - 1, firstSeq: last + 1 });
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:BACKLOG' } })).toMatchObject({ status: 'OPEN', severity: 'WARNING' });
      // Que el sellado haya fallado es crítico: no se queda en un aviso.
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:UNCHECKED' } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', detailJson: { kind: 'UNCHECKED', step: 'SEAL' } });
      // La conciliación del dinero sigue: el paso de la cadena no lanza.
      await expect(checkAuditChain(tx, TEST_HMAC_SECRET, now)).resolves.toMatchObject({ newProblems: 0 });
      // Quitada la fila, el sellado y la comprobación terminan sin fallos y las dos alertas de la ejecución se cierran solas (la de lo roto sigue).
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`DELETE FROM ${table('AuditLog')} WHERE "chainSeq" = 2147483647`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      const statuses = await tx.opsAlert.findMany({ where: { type: 'AUDIT_CHAIN_BROKEN' }, select: { dedupeKey: true, status: true }, orderBy: { dedupeKey: 'asc' } });
      expect(statuses).toEqual([
        { dedupeKey: 'AUDIT_CHAIN_BROKEN:BACKLOG', status: 'RESOLVED' },
        { dedupeKey: 'AUDIT_CHAIN_BROKEN:TAMPERED', status: 'OPEN' },
        { dedupeKey: 'AUDIT_CHAIN_BROKEN:UNCHECKED', status: 'RESOLVED' }
      ]);
    });
  });

  it('un hueco que se amplía desde un número ya avisado avisa de los números nuevos', async () => {
    await inRollback(async (tx) => {
      const now = new Date();
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      for (let index = 0; index < 3; index += 1) await audit(tx, { action: 'test.chain_grow' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      // Se borran las dos últimas: se avisa de sus dos números.
      const tail = await tx.auditLog.findMany({ where: { chainSeq: { not: null } }, orderBy: { chainSeq: 'desc' }, take: 2, select: { id: true } });
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`DELETE FROM ${table('AuditLog')} WHERE id IN (${tail.map((row) => row.id).join(', ')})`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      const next = await audit(tx, { action: 'test.chain_grow_next' });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBe(2);
      const alert = await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:TAMPERED' } });
      await tx.opsAlert.update({ where: { id: alert.id }, data: { status: 'RESOLVED', resolvedAt: now } });
      // Después se borra la fila que siguió al hueco: el hueco crece desde un número ya avisado y solo su número nuevo (y el eslabón que rompe) se avisan.
      await audit(tx, { action: 'test.chain_grow_after' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`DELETE FROM ${table('AuditLog')} WHERE id = ${next.id}`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBe(2);
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'OPEN', detailJson: expect.objectContaining({ rows: 2, missing: 1, changed: 1 }) });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBe(0);
    });
  });

  it('una fila con una fecha imposible no entra por la aplicación y, puesta saltándose la base, no deja la cadena sin alerta crítica', async () => {
    const poison = `INSERT INTO ${table('AuditLog')} ("actorType", "action", "targetType", "targetId", "occurredAt") VALUES ('USER', 'test.chain_poison', 'Initiative', '1', 'infinity')`;
    await inRollback(async (tx) => {
      const now = new Date();
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      await audit(tx, { action: 'test.chain_poison_base' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      const last = (await tx.auditLog.findFirstOrThrow({ where: { chainSeq: { not: null } }, orderBy: { chainSeq: 'desc' } })).chainSeq!;
      await rejectedIn(tx, poison, /KORUM_AUDIT_CHAIN/);
      // Saltándose la base: la fila y su sello falso, con el número siguiente.
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(poison);
      await tx.$executeRawUnsafe(
        `UPDATE ${table('AuditLog')} SET "chainSeq" = ${last + 1}, "chainHash" = '${'a'.repeat(64)}', "personDigest" = '${'b'.repeat(64)}', "networkDigest" = '${'c'.repeat(64)}', "personNonce" = '${'d'.repeat(32)}', "networkNonce" = '${'e'.repeat(32)}', "sealedAt" = now() WHERE "action" = 'test.chain_poison'`
      );
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      // La fecha imposible se lee como una fecha no válida: la fila no cuadra con su sello y abre la alerta crítica, sin parar la comprobación.
      await expect(checkAuditChain(tx, TEST_HMAC_SECRET, now)).resolves.toMatchObject({ newProblems: 1 });
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:TAMPERED' } })).toMatchObject({ severity: 'CRITICAL', status: 'OPEN', detailJson: expect.objectContaining({ changed: 1, firstSeq: last + 1 }) });
    });
  });

  it('una ejecución sin tiempo para comprobar nada abre la alerta crítica, y la siguiente que comprueba la cierra', async () => {
    await inRollback(async (tx) => {
      const now = new Date();
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      await audit(tx, { action: 'test.chain_starved' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      await audit(tx, { action: 'test.chain_starved_more' });
      // El plazo ya pasó: se sella un tramo, pero la comprobación no llega a mirar ninguna fila.
      await expect(checkAuditChain(tx, TEST_HMAC_SECRET, now, Date.now() - 1)).resolves.toMatchObject({ verified: 0 });
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:UNCHECKED' } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', detailJson: { kind: 'UNCHECKED', step: 'VERIFY' } });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      expect(await tx.opsAlert.findUniqueOrThrow({ where: { dedupeKey: 'AUDIT_CHAIN_BROKEN:UNCHECKED' } })).toMatchObject({ status: 'RESOLVED' });
    });
  });

  it('un cursor de la comprobación sin firma no sirve para saltarse filas', async () => {
    await inRollback(async (tx) => {
      const now = new Date();
      await tx.platformSetting.deleteMany({ where: { key: { in: [VERIFY_CURSOR_KEY, REPORTED_BREAKS_KEY] } } });
      await tx.opsAlert.deleteMany({ where: { type: 'AUDIT_CHAIN_BROKEN' } });
      const victim = await audit(tx, { action: 'test.chain_cursor_victim' });
      await audit(tx, { action: 'test.chain_cursor_after' });
      await checkAuditChain(tx, TEST_HMAC_SECRET, now);
      const head = (await tx.auditLog.findFirstOrThrow({ where: { chainSeq: { not: null } }, orderBy: { chainSeq: 'desc' } })).chainSeq!;
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(`UPDATE ${table('AuditLog')} SET "action" = 'test.chain_cursor_changed' WHERE id = ${victim.id}`);
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      // Quien adelanta el cursor hasta el final para que no se mire la fila cambiada: sin firma, se empieza desde el principio.
      await tx.platformSetting.upsert({ where: { key: VERIFY_CURSOR_KEY }, create: { key: VERIFY_CURSOR_KEY, valueJson: head }, update: { valueJson: head } });
      expect((await checkAuditChain(tx, TEST_HMAC_SECRET, now)).newProblems).toBeGreaterThanOrEqual(1);
    });
  });
});
