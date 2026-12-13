import { describe, expect, it } from 'vitest';
import { auditChainAlertOf } from '@/core/admin/console-alert-details';
import { canonicalJson, CHAIN_GENESIS, coreOf, sealRow, verifyRow, type AuditChainRow, type AuditChainSeal } from '@/core/audit/audit-chain';
import { subtractRanges } from '@/core/audit/seq-ranges';
import { UNLINKED_ACCOUNT } from '@/core/privacy/retention-unlink';

/**
 * QA-SEC16 (Sprint 5.11a, P18): la cadena de huellas de la auditoría. Cada fila sellada se comprueba con la anterior; un cambio se ve, y la purga legítima de
 * lo personal (IP y navegador, o la cuenta al desvincularla) no rompe la cadena ni deja una huella con la que volver a unir la fila con la persona.
 */

const SECRET = 'unit-data-hmac-secret-abcdefghijklmnopqrstuvwxyz';
const NOW = new Date('2026-12-12T22:00:00.000Z');
const OLD = new Date('2025-06-01T10:00:00.000Z');

function row(overrides: Partial<AuditChainRow> = {}): AuditChainRow {
  return {
    id: 41,
    occurredAt: new Date('2026-12-10T09:30:00.000Z'),
    actorType: 'USER',
    actorUserId: 'user-ana',
    organizationId: 'org-ampa',
    action: 'payout.approved',
    targetType: 'EscrowPayout',
    targetId: '9',
    ipHash: 'a'.repeat(64),
    userAgent: 'Mozilla/5.0',
    metadataJson: { amountCents: 125000, by: 'user-ana', nested: { b: 2, a: 1 } },
    requestId: 'abcdefghijklmnopqrst',
    ...overrides
  };
}

type Sealed = AuditChainRow & AuditChainSeal;

function chain(rows: AuditChainRow[]): Sealed[] {
  let previous = CHAIN_GENESIS;
  return rows.map((item, index) => {
    const seal = sealRow(SECRET, item, index + 1, previous);
    previous = seal.chainHash;
    return { ...item, ...seal };
  });
}

const previousOf = (rows: Sealed[], index: number) => (index === 0 ? CHAIN_GENESIS : rows[index - 1]!.chainHash);

describe('QA-SEC16 · cadena de huellas de la auditoría', () => {
  it('el mismo contenido da siempre la misma huella, con las claves en cualquier orden', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 0 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"x":0,"y":1}]},"b":1}');
    expect(coreOf(row({ metadataJson: { nested: { a: 1, b: 2 }, by: 'user-ana', amountCents: 125000 } }))).toBe(coreOf(row()));
  });

  it('una cadena recién sellada se comprueba entera sin problemas', () => {
    const rows = chain([row(), row({ id: 42, action: 'payout.signed', requestId: null }), row({ id: 43, actorUserId: null, actorType: 'SYSTEM', ipHash: null, userAgent: null })]);
    rows.forEach((item, index) => expect(verifyRow(SECRET, item, previousOf(rows, index), NOW)).toEqual([]));
    expect(new Set(rows.map((item) => item.personNonce)).size).toBe(3);
    expect(rows.every((item) => /^[0-9a-f]{64}$/.test(item.chainHash) && /^[0-9a-f]{32}$/.test(item.personNonce!))).toBe(true);
  });

  it('ve cualquier cambio en lo fijo, en la persona o en la red, y el de una huella rompe también el eslabón siguiente', () => {
    const rows = chain([row(), row({ id: 42 })]);
    const first = rows[0]!;
    expect(verifyRow(SECRET, { ...first, metadataJson: { ...(first.metadataJson as object), amountCents: 1 } }, CHAIN_GENESIS, NOW)).toEqual(['HASH']);
    expect(verifyRow(SECRET, { ...first, action: 'payout.rejected' }, CHAIN_GENESIS, NOW)).toEqual(['HASH']);
    expect(verifyRow(SECRET, { ...first, requestId: 'zzzzzzzzzzzzzzzzzzzz' }, CHAIN_GENESIS, NOW)).toEqual(['HASH']);
    expect(verifyRow(SECRET, { ...first, actorUserId: 'user-otro' }, CHAIN_GENESIS, NOW)).toEqual(['PERSON']);
    expect(verifyRow(SECRET, { ...first, metadataJson: { ...(first.metadataJson as object), by: 'user-otro' } }, CHAIN_GENESIS, NOW)).toEqual(['PERSON']);
    expect(verifyRow(SECRET, { ...first, userAgent: 'curl/8' }, CHAIN_GENESIS, NOW)).toEqual(['NETWORK']);
    expect(verifyRow(SECRET, { ...first, chainSeq: 7 }, CHAIN_GENESIS, NOW)).toEqual(['HASH']);
    // Rehacer una huella sin el secreto no sirve: el eslabón no cuadra, y el siguiente tampoco (encadena la huella guardada).
    const forged = { ...first, chainHash: 'f'.repeat(64) };
    expect(verifyRow(SECRET, forged, CHAIN_GENESIS, NOW)).toEqual(['HASH']);
    expect(verifyRow(SECRET, rows[1]!, forged.chainHash, NOW)).toEqual(['HASH']);
    // Con otro secreto, nada cuadra.
    expect(verifyRow('otro-secreto-de-al-menos-treinta-y-dos-caracteres', first, CHAIN_GENESIS, NOW)).toEqual(['HASH', 'PERSON', 'NETWORK']);
  });

  it('la purga de la IP y el navegador a los 12 meses, borrando su sal, sigue cuadrando; sin borrar el dato, no', () => {
    const [sealed] = chain([row({ occurredAt: OLD })]);
    const purged = { ...sealed!, ipHash: null, userAgent: null, networkNonce: null };
    expect(verifyRow(SECRET, purged, CHAIN_GENESIS, NOW)).toEqual([]);
    expect(verifyRow(SECRET, { ...sealed!, networkNonce: null }, CHAIN_GENESIS, NOW)).toEqual(['NETWORK']);
    // Sin la sal, la huella guardada ya no permite comprobar qué IP o navegador había.
    expect(verifyRow(SECRET, { ...purged, ipHash: sealed!.ipHash, userAgent: sealed!.userAgent }, CHAIN_GENESIS, NOW)).toEqual(['NETWORK']);
    // En una fila reciente nadie vacía la red: quien la vacíe con su sal se ve (ninguna purga lo hace antes de 12 meses).
    const [recent] = chain([row()]);
    expect(verifyRow(SECRET, { ...recent!, ipHash: null, userAgent: null, networkNonce: null }, CHAIN_GENESIS, NOW)).toEqual(['NETWORK']);
  });

  it('desvincular a la persona con su plazo, borrando su sal, sigue cuadrando; antes de tiempo o a medias, no', () => {
    // Una traza de seguridad, a los 12 meses.
    const [sealed] = chain([row({ occurredAt: OLD, action: 'tenant.access_denied', targetType: 'User', targetId: 'user-luis' })]);
    const unlinked = { ...sealed!, actorUserId: null, targetId: UNLINKED_ACCOUNT, metadataJson: { amountCents: 125000, nested: { b: 2, a: 1 } }, personNonce: null };
    expect(verifyRow(SECRET, unlinked, CHAIN_GENESIS, NOW)).toEqual([]);
    expect(verifyRow(SECRET, unlinked, CHAIN_GENESIS, new Date(OLD.getTime() + 30 * 86_400_000))).toEqual(['PERSON']);
    expect(verifyRow(SECRET, { ...unlinked, metadataJson: sealed!.metadataJson }, CHAIN_GENESIS, NOW)).toEqual(['PERSON']);
    expect(verifyRow(SECRET, { ...sealed!, personNonce: null }, CHAIN_GENESIS, NOW)).toEqual(['PERSON']);
    // Desvincular cambia la persona, pero no lo fijo: el eslabón sigue igual.
    expect(coreOf(unlinked)).toBe(coreOf(sealed!));
    // El resto de la auditoría guarda a la persona 6 ejercicios: desvincularla a los 18 meses se ve; pasado su plazo fiscal, no.
    const [fiscal] = chain([row({ occurredAt: OLD })]);
    const early = { ...fiscal!, actorUserId: null, metadataJson: { amountCents: 125000, nested: { b: 2, a: 1 } }, personNonce: null };
    expect(verifyRow(SECRET, early, CHAIN_GENESIS, NOW)).toEqual(['PERSON']);
    expect(verifyRow(SECRET, early, CHAIN_GENESIS, new Date('2032-01-01T12:00:00.000Z'))).toEqual([]);
  });

  it('la alerta de la consola solo enseña recuentos, números de la cadena y una fecha', () => {
    expect(auditChainAlertOf('RECONCILIATION_MISMATCH', { kind: 'TAMPERED' })).toBeNull();
    expect(auditChainAlertOf('AUDIT_CHAIN_BROKEN', { kind: 'TAMPERED', rows: 3, changed: 2, person: 0, network: 1, missing: -1, firstSeq: 17, seqs: [17, 18], extra: 'x' })).toEqual({
      kind: 'TAMPERED',
      rows: 3,
      changed: 2,
      person: 0,
      network: 1,
      missing: 0,
      firstSeq: 17
    });
    expect(auditChainAlertOf('AUDIT_CHAIN_BROKEN', { kind: 'BACKLOG', rows: 12, oldestAt: '2026-12-09T03:00:00.000Z' })).toEqual({ kind: 'BACKLOG', rows: 12, oldestAt: '2026-12-09T03:00:00.000Z' });
    expect(auditChainAlertOf('AUDIT_CHAIN_BROKEN', { kind: 'BACKLOG', rows: 'muchas', oldestAt: '<script>' })).toEqual({ kind: 'BACKLOG', rows: 0, oldestAt: null });
    expect(auditChainAlertOf('AUDIT_CHAIN_BROKEN', null)).toMatchObject({ kind: 'TAMPERED', rows: 0, firstSeq: null });
    expect(auditChainAlertOf('AUDIT_CHAIN_BROKEN', { kind: 'UNCHECKED', step: 'SEAL', error: 'texto' })).toEqual({ kind: 'UNCHECKED' });
  });

  it('una fecha imposible puesta en la base no hace fallar el sello ni la comprobación, y la fila cambiada se ve', () => {
    const poisoned = row({ occurredAt: new Date(Number.NaN) });
    expect(() => coreOf(poisoned)).not.toThrow();
    const [sealed] = chain([poisoned]);
    expect(verifyRow(SECRET, sealed!, CHAIN_GENESIS, NOW)).toEqual([]);
    const [honest] = chain([row()]);
    expect(verifyRow(SECRET, { ...honest!, occurredAt: new Date(Number.NaN) }, CHAIN_GENESIS, NOW)).toEqual(['HASH']);
  });

  it('lo nuevo de un hueco son solo los números que aún no se habían avisado', () => {
    expect(subtractRanges([91, 110], [[91, 100]])).toEqual([[101, 110]]);
    expect(subtractRanges([1, 20], [[3, 5], [9, 9], [15, 30]])).toEqual([[1, 2], [6, 8], [10, 14]]);
    expect(subtractRanges([4, 4], [[1, 10]])).toEqual([]);
    expect(subtractRanges([4, 6], [])).toEqual([[4, 6]]);
    expect(subtractRanges([4, 6], [[7, 9], [1, 2]])).toEqual([[4, 6]]);
  });
});
