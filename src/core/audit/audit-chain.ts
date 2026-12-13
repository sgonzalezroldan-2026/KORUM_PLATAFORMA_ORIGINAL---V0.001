import { createHash, randomBytes } from 'node:crypto';
import { dataHmac, safeEqual } from '@/core/security/data-hmac';
import { SECURITY_ACTIONS } from '@/core/audit/audit-catalog';
import { fiscalCutoff, RETENTION } from '@/core/privacy/retention-policy';
import { AUDIT_PERSON_KEYS, UNLINKED_ACCOUNT } from '@/core/privacy/retention-unlink';

/**
 * Cadena de huellas de la auditoría (Sprint 5.11a, P18, `QA-SEC16`). Funciones puras: qué se huella de cada fila, cómo se encadena y cómo se comprueba. El
 * sellado y la comprobación con la base están en `src/services/audit/audit-chain.service.ts`.
 *
 * - **Qué protege:** que una fila ya sellada no cambie, que no desaparezca (los números de la cadena son seguidos) y que no se cuele una fila con un número
 *   que no le toca. La huella es un HMAC con `DATA_HMAC_SECRET`, que no está en la base: quien solo tenga la base no puede rehacer la cadena.
 * - **Lo que la purga vacía legítimamente** (tabla de plazos §3.10): la IP y el navegador a los 12 meses, y la cuenta de quien actuó, la cuenta a la que se
 *   refiere y las claves de cuentas de los detalles al desvincularla. Por eso cada fila tiene tres partes:
 *   1. **Lo fijo** (`coreOf`): número, fecha, tipo de actor, entidad, acción, objetivo (salvo si es una cuenta), detalles sin las claves de cuentas y el
 *      identificador de la petición. Se vuelve a calcular siempre.
 *   2. **La persona** (`personOf`) y 3. **la red** (`networkOf`): se guardan como huellas con una sal aleatoria de la fila (`personNonce`, `networkNonce`).
 *      Mientras está la sal, la huella se comprueba con lo que dice la fila. La purga borra la sal a la vez que el dato: desde entonces la huella sigue
 *      encadenada, pero ya no permite volver a unir la fila con su cuenta, su IP o su navegador, ni siquiera a KORUM. Una fila sin sal solo es buena si de
 *      verdad ya no dice nada de la persona (o de la red) y, la persona, si tiene más de 12 meses (lo que exige también la base).
 * - **Encadenado:** `chainHash(n) = HMAC(n | chainHash(n−1) | lo fijo | huella de la persona | huella de la red)`. Para comprobar una fila basta la anterior:
 *   se puede repasar la cadena por tramos.
 */

export const CHAIN_GENESIS = 'korum-audit-chain-v1';
const PURPOSE = { chain: 'audit-chain', person: 'audit-chain-person', network: 'audit-chain-network' } as const;
/**
 * Lo más pronto que una purga vacía algo de una fila: la red (`purgeNetworkHashes`) y la persona de una traza de seguridad (`unlinkOldSecurityTraces`), a los
 * 12 meses. Con un día de margen por si el reloj de la aplicación y el de la base no coinciden: la guarda de la base exige lo mismo (`interval '364 days'`).
 */
export const PURGE_MIN_AGE_MS = (RETENTION.networkHashDays - 1) * 86_400_000;
const SECURITY = new Set(SECURITY_ACTIONS);

/** ¿Pudo una purga legítima desvincular ya a la persona? Las trazas de seguridad, con 12 meses; el resto, cuando vence su plazo fiscal (6 ejercicios). */
function personPurgeDue(row: AuditChainRow, now: Date): boolean {
  if (SECURITY.has(row.action)) return now.getTime() - row.occurredAt.getTime() > PURGE_MIN_AGE_MS;
  return row.occurredAt < fiscalCutoff(now, RETENTION.fiscalYears);
}

export interface AuditChainRow {
  id: number;
  occurredAt: Date;
  actorType: string;
  actorUserId: string | null;
  organizationId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  ipHash: string | null;
  userAgent: string | null;
  metadataJson: unknown;
  requestId: string | null;
}

export interface AuditChainSeal {
  chainSeq: number;
  chainHash: string;
  personDigest: string;
  networkDigest: string;
  personNonce: string | null;
  networkNonce: string | null;
}

export type AuditChainProblem = 'HASH' | 'PERSON' | 'NETWORK';

/** JSON con las claves ordenadas en todos los niveles: el mismo objeto da siempre el mismo texto. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const personKeys: readonly string[] = AUDIT_PERSON_KEYS;

function metadataWithoutPeople(metadata: unknown): unknown {
  return isRecord(metadata) ? Object.fromEntries(Object.entries(metadata).filter(([key]) => !personKeys.includes(key))) : metadata;
}

function peopleInMetadata(metadata: unknown): Record<string, unknown> {
  return isRecord(metadata) ? Object.fromEntries(Object.entries(metadata).filter(([key]) => personKeys.includes(key))) : {};
}

export function coreOf(row: AuditChainRow): string {
  return canonicalJson({
    id: row.id,
    // Una fecha imposible (puesta en la base saltándose la aplicación) no hace fallar el sello ni la comprobación: cuenta como su texto fijo.
    occurredAt: Number.isFinite(row.occurredAt.getTime()) ? row.occurredAt.toISOString() : 'invalid',
    actorType: row.actorType,
    organizationId: row.organizationId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetType === 'User' ? null : row.targetId,
    metadata: metadataWithoutPeople(row.metadataJson),
    requestId: row.requestId
  });
}

export function personOf(row: AuditChainRow): string {
  return canonicalJson({ actorUserId: row.actorUserId, targetUser: row.targetType === 'User' ? row.targetId : null, metadata: peopleInMetadata(row.metadataJson) });
}

export function networkOf(row: AuditChainRow): string {
  return canonicalJson({ ipHash: row.ipHash, userAgent: row.userAgent });
}

/** La fila ya no dice nada de la persona: sin autor, con la cuenta objetivo desvinculada y sin claves de cuentas en los detalles. */
export function personRemoved(row: AuditChainRow): boolean {
  return row.actorUserId === null && (row.targetType !== 'User' || row.targetId === UNLINKED_ACCOUNT) && Object.keys(peopleInMetadata(row.metadataJson)).length === 0;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const partDigest = (secret: string, purpose: string, nonce: string, part: string) => dataHmac(secret, purpose, `${nonce}\n${part}`);

export function linkHash(secret: string, seq: number, previousHash: string, core: string, personDigest: string, networkDigest: string): string {
  return dataHmac(secret, PURPOSE.chain, [seq, previousHash, sha256(core), personDigest, networkDigest].join('|'));
}

export const newChainNonce = (): string => randomBytes(16).toString('hex');

/** Sello de una fila: su número, sus huellas con sales nuevas y su eslabón, encadenado al anterior. */
export function sealRow(secret: string, row: AuditChainRow, seq: number, previousHash: string, nonces: { person: string; network: string } = { person: newChainNonce(), network: newChainNonce() }): AuditChainSeal {
  const personDigest = partDigest(secret, PURPOSE.person, nonces.person, personOf(row));
  const networkDigest = partDigest(secret, PURPOSE.network, nonces.network, networkOf(row));
  return { chainSeq: seq, chainHash: linkHash(secret, seq, previousHash, coreOf(row), personDigest, networkDigest), personDigest, networkDigest, personNonce: nonces.person, networkNonce: nonces.network };
}

/** Problemas de una fila sellada, comparada con el eslabón anterior que guarda la base. Vacío si está bien. */
export function verifyRow(secret: string, row: AuditChainRow & AuditChainSeal, previousHash: string, now: Date): AuditChainProblem[] {
  const problems: AuditChainProblem[] = [];
  if (!safeEqual(linkHash(secret, row.chainSeq, previousHash, coreOf(row), row.personDigest, row.networkDigest), row.chainHash)) problems.push('HASH');
  const personOk =
    row.personNonce !== null
      ? safeEqual(partDigest(secret, PURPOSE.person, row.personNonce, personOf(row)), row.personDigest)
      : personRemoved(row) && personPurgeDue(row, now);
  if (!personOk) problems.push('PERSON');
  const networkOk = row.networkNonce !== null ? safeEqual(partDigest(secret, PURPOSE.network, row.networkNonce, networkOf(row)), row.networkDigest) : row.ipHash === null && row.userAgent === null && now.getTime() - row.occurredAt.getTime() > PURGE_MIN_AGE_MS;
  if (!networkOk) problems.push('NETWORK');
  return problems;
}
