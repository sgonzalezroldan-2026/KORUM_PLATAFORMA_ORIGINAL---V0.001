import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { getEnv } from '@/config/env';
import { getKeyring } from '@/config/keyring';
import type { Keyring } from '@/core/security/crypto';
import { hasPlainSecrets, mentionsAnySecretField, OutboxSealingError, sealOutboxPayload } from '@/core/security/outbox-secret-seal';
import { currentRequestId } from './request-id';

/**
 * Cliente de base de datos de KORUM (Prisma ORM 7 + adaptador `pg`).
 * La extensión `append-only` impide editar o borrar asientos, apuntes, auditoría y el archivo de textos legales desde la aplicación; la base de datos lo
 * impide además con triggers (migración `*_ledger_immutability`), así que ni un SQL escrito a mano puede saltárselo.
 */

const APPEND_ONLY_OPERATIONS = new Set(['update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany']);

/**
 * Los asientos solo se crean de uno en uno con sus apuntes anidados (`ledgerJournal.create`, que usa `postJournal`).
 * Crear apuntes sueltos o asientos en bloque saltaría la validación del servicio.
 */
const LEDGER_BULK_OR_LOOSE_CREATES = new Set(['create', 'createMany', 'createManyAndReturn']);

export class ImmutableRecordError extends Error {
  constructor(model: string, operation: string) {
    super(`KORUM_IMMUTABLE: ${operation} no está permitido en ${model}; la contabilidad, la auditoría y el archivo de textos legales solo admiten altas (corrige con un contra-asiento o publica una versión nueva).`);
    this.name = 'ImmutableRecordError';
  }
}

interface AppendOnlyArgs {
  model?: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
}

function appendOnly({ model, operation, args, query }: AppendOnlyArgs) {
  if (APPEND_ONLY_OPERATIONS.has(operation)) throw new ImmutableRecordError(model ?? 'modelo', operation);
  return query(args);
}

/** Asientos: además de solo-alta, nada de altas en bloque (cada asiento se valida con sus apuntes). */
function journalGuard(params: AppendOnlyArgs) {
  if (params.operation === 'createMany' || params.operation === 'createManyAndReturn') {
    throw new ImmutableRecordError(params.model ?? 'LedgerJournal', `${params.operation} (usa postJournal)`);
  }
  return appendOnly(params);
}

/** Apuntes: solo nacen anidados dentro de su asiento; nunca sueltos ni en bloque. */
function entryGuard(params: AppendOnlyArgs) {
  if (LEDGER_BULK_OR_LOOSE_CREATES.has(params.operation)) {
    throw new ImmutableRecordError(params.model ?? 'EscrowLedgerEntry', `${params.operation} (los apuntes se crean con postJournal)`);
  }
  return appendOnly(params);
}

/**
 * Auditoría: solo-alta, con las tres excepciones que también admite su trigger (`DATA_RETENTION_PURGE`, tabla de plazos §3.10):
 * - vaciar a la vez la IP (HMAC) y el navegador a los 12 meses (`updateMany`), con la sal de su huella en la cadena;
 * - **desvincular a la persona** al vencer su plazo (Sprint 5.10b; `update` de una fila): la cuenta de quien actuó a vacío, la cuenta a la que se refiere a
 *   `desvinculado`, los detalles sin las claves que guardan cuentas (`retention-unlink.ts`) y, desde el Sprint 5.11a, sin la sal de su huella en la cadena. El
 *   trigger comprueba que los detalles solo pierden esas claves.
 * - **sellarla** en la cadena de huellas (Sprint 5.11a; `update` de una fila con los siete campos del sello y nada más).
 * Cualquier otro campo en `data` se rechaza.
 */
const AUDIT_SEAL_FIELDS = ['chainHash', 'chainSeq', 'networkDigest', 'networkNonce', 'personDigest', 'personNonce', 'sealedAt'].join(',');

function auditGuard(params: AppendOnlyArgs) {
  const data = (params.args as { data?: Record<string, unknown> } | undefined)?.data;
  // Desde el Sprint 5.11a, con cada una se borra también la sal de su huella en la cadena de la auditoría (`networkNonce`, `personNonce`).
  const onlyAnonymizes =
    params.operation === 'updateMany' && data !== undefined && Object.keys(data).sort().join(',') === 'ipHash,networkNonce,userAgent' && data.ipHash === null && data.userAgent === null && data.networkNonce === null;
  const unlinks =
    params.operation === 'update' &&
    data !== undefined &&
    data.actorUserId === null &&
    data.personNonce === null &&
    Object.keys(data).every((key) => ['actorUserId', 'personNonce', 'targetId', 'metadataJson'].includes(key)) &&
    (data.targetId === undefined || data.targetId === 'desvinculado');
  // El sello de la cadena (Sprint 5.11a, `audit-chain.service.ts`): una fila, todos sus campos a la vez y nada más; la base comprueba que solo se sella una vez.
  const seals = params.operation === 'update' && data !== undefined && Object.keys(data).sort().join(',') === AUDIT_SEAL_FIELDS && Object.values(data).every((value) => value !== null && value !== undefined);
  if (onlyAnonymizes || unlinks || seals) return params.query(params.args);
  if (params.operation === 'create' || params.operation === 'createMany' || params.operation === 'createManyAndReturn') return withRequestId(params);
  return appendOnly(params);
}

/**
 * Cada fila nueva de la auditoría lleva el identificador de la petición que la escribe (Sprint 5.11a, P18), el mismo de Sentry y del registro del servidor,
 * salvo que quien la escribe ya lo traiga. Fuera de una petición queda vacío.
 */
async function withRequestId(params: AppendOnlyArgs) {
  const args = params.args as { data?: Record<string, unknown> | Record<string, unknown>[] } | undefined;
  const requestId = await currentRequestId();
  if (!requestId || !args?.data) return params.query(params.args);
  const stamp = (row: Record<string, unknown>) => (row.requestId === undefined ? { ...row, requestId } : row);
  return params.query({ ...args, data: Array.isArray(args.data) ? args.data.map(stamp) : stamp(args.data) });
}

/**
 * Bandeja de salida (Sprint 5.11a, P18, `QA-SEC15`): los campos secretos de cada email (enlaces y códigos de un solo uso, `OUTBOX_SECRET_FIELDS`) se cifran al
 * darlo de alta, sea cual sea el servicio que lo escribe (`create`, `createMany` o el alta de un `upsert`; también una modificación que diga su plantilla).
 * Sin llavero, un email con secretos no se guarda (`OutboxSealingError`): nunca en claro.
 */
function outboxGuard(keyring: (() => Keyring) | undefined) {
  // `idempotencyKey` sale de la fila o, en un `upsert` o un `update`, de su `where`; nunca se añade a lo que se escribe. Quien reescribe el payload de un
  // mensaje ya guardado dice su plantilla (`templateKey`, el mismo valor): sin ella, un payload con un campo que es secreto en alguna plantilla no se guarda.
  const seal = (row: Record<string, unknown>, whereKey?: unknown) => {
    if (row.payloadJson === undefined) return row;
    if (typeof row.templateKey !== 'string') {
      if (mentionsAnySecretField(row.payloadJson)) throw new OutboxSealingError(null, 'UNKNOWN_MESSAGE');
      return row;
    }
    if (!hasPlainSecrets(row.templateKey, row.payloadJson)) return row;
    const idempotencyKey = typeof row.idempotencyKey === 'string' ? row.idempotencyKey : whereKey;
    if (typeof idempotencyKey !== 'string') throw new OutboxSealingError(row.templateKey, 'UNKNOWN_MESSAGE');
    return { ...row, payloadJson: sealOutboxPayload(keyring ? keyring() : null, { templateKey: row.templateKey, idempotencyKey, payload: row.payloadJson }) };
  };
  const sealData = (data: unknown) => (Array.isArray(data) ? data.map((row: Record<string, unknown>) => seal(row)) : data && typeof data === 'object' ? seal(data as Record<string, unknown>) : data);
  return ({ operation, args, query }: AppendOnlyArgs) => {
    const input = args as { data?: unknown; create?: Record<string, unknown>; update?: Record<string, unknown>; where?: { idempotencyKey?: unknown } } | undefined;
    if (!input) return query(args);
    if (operation === 'create' || operation === 'createMany' || operation === 'createManyAndReturn') return query({ ...input, data: sealData(input.data) });
    const whereKey = input.where?.idempotencyKey;
    if (operation === 'upsert') {
      return query({ ...input, ...(input.create ? { create: seal(input.create, whereKey) } : {}), ...(input.update ? { update: seal(input.update, whereKey) } : {}) });
    }
    if ((operation === 'update' || operation === 'updateMany' || operation === 'updateManyAndReturn') && input.data && typeof input.data === 'object' && !Array.isArray(input.data)) {
      return query({ ...input, data: seal(input.data as Record<string, unknown>, whereKey) });
    }
    return query(args);
  };
}

/**
 * Aceptaciones de los textos legales: solo altas y nunca se reescriben. Se borran únicamente cuando vence su plazo (tabla de plazos §3.9): la del alta de una entidad
 * que nunca verificó su email, a los 7 días (Sprint 5.10b); las de una entidad cerrada hace más de 6 años (Sprint 5.10d); y la del pago de un comercio que nunca
 * se cobró, con su cobro, a los 30 días (Sprint 5.16b). La base (`LegalAcceptance_delete_guard`) solo admite esos borrados e impide vaciar la tabla; aquí solo
 * se deja pasar el `deleteMany`. Desde el Sprint 5.15, también **dejar sin cuenta** (`updateMany` con `userId: null` y nada más)
 * la aceptación de un pago cuando su pago deja de estar unido a la cuenta, a los 6 años (`retention-unlink.ts`): es lo único que admite su trigger.
 */
function acceptanceGuard(params: AppendOnlyArgs) {
  const data = (params.args as { data?: Record<string, unknown> } | undefined)?.data;
  const where = (params.args as { where?: Record<string, unknown> } | undefined)?.where;
  // Solo las aceptaciones de pagos (con su `contributionId` en el filtro): las del alta, la cuenta y Mi Hucha siguen sin poder tocarse desde aquí.
  const unlinks = params.operation === 'updateMany' && data !== undefined && Object.keys(data).join(',') === 'userId' && data.userId === null && where?.contributionId !== undefined && where.contributionId !== null;
  return params.operation === 'deleteMany' || unlinks ? params.query(params.args) : appendOnly(params);
}

export interface CreatePrismaClientOptions {
  connectionString: string;
  /** Esquema de PostgreSQL. Por defecto `public`; las pruebas de integración usan uno propio (`korum_test`). */
  schema?: string;
  /** Tamaño máximo del pool de conexiones (por defecto, el de `pg`: 10). */
  maxConnections?: number;
  /** Esperas por defecto de las transacciones interactivas (Prisma: 2 s para conseguir conexión, 5 s de duración). */
  transactionOptions?: { maxWait?: number; timeout?: number };
  /** Llavero con que se cifran los secretos de la bandeja de salida (Sprint 5.11a). Sin él, un email con secretos no se puede dar de alta. */
  keyring?: () => Keyring;
}

export function createPrismaClient({ connectionString, schema, maxConnections, transactionOptions, keyring }: CreatePrismaClientOptions) {
  const adapter = new PrismaPg({ connectionString, max: maxConnections }, schema ? { schema } : undefined);
  return new PrismaClient({ adapter, ...(transactionOptions ? { transactionOptions } : {}) }).$extends({
    name: 'korum-append-only',
    query: {
      ledgerJournal: { $allOperations: journalGuard },
      escrowLedgerEntry: { $allOperations: entryGuard },
      auditLog: { $allOperations: auditGuard },
      outboxMessage: { $allOperations: outboxGuard(keyring) },
      // Archivo de textos legales y aceptaciones (Sprint 5.10a): solo altas. La única modificación que admite su trigger (dejar una aceptación sin cuenta
      // al borrarse la cuenta) la hace la propia base con su clave foránea, nunca la aplicación; borrarla solo al vencer su plazo (5.10b).
      legalDocumentVersion: { $allOperations: appendOnly },
      legalAcceptance: { $allOperations: acceptanceGuard }
    }
  });
}

export type KorumPrismaClient = ReturnType<typeof createPrismaClient>;

const globalForPrisma = globalThis as unknown as { korumPrisma?: KorumPrismaClient };

/**
 * Cliente compartido de la aplicación. Se crea al primer uso (no al importar) para que `next build` no necesite la base de
 * datos, y se reutiliza entre recargas en desarrollo para no agotar conexiones.
 */
export function getPrisma(): KorumPrismaClient {
  globalForPrisma.korumPrisma ??= createPrismaClient({ ...connectionFromUrl(getEnv().DATABASE_URL), keyring: getKeyring });
  return globalForPrisma.korumPrisma;
}

/**
 * `?schema=` en `DATABASE_URL` (como lo entiende `prisma migrate`) elige el esquema de PostgreSQL: lo usan las pruebas de navegador, que
 * trabajan en un esquema propio (`korum_e2e`). `pg` no conoce ese parámetro ni `connection_limit`, así que se quitan de la cadena y se pasan
 * al adaptador.
 */
export function connectionFromUrl(databaseUrl: string): CreatePrismaClientOptions {
  const parsed = new URL(databaseUrl);
  const schema = parsed.searchParams.get('schema') ?? undefined;
  // `connection_limit` (también de Prisma): la base local sin Docker (PGlite) solo admite una conexión a la vez.
  const limit = Number(parsed.searchParams.get('connection_limit') ?? '') || undefined;
  parsed.searchParams.delete('schema');
  parsed.searchParams.delete('connection_limit');
  // Con una sola conexión las transacciones se ponen en cola: los 2 s que Prisma da para conseguir conexión son de un servidor con pool.
  const queued = limit === 1 ? { transactionOptions: { maxWait: 60_000, timeout: 120_000 } } : {};
  return { connectionString: schema || limit ? parsed.toString() : databaseUrl, schema, maxConnections: limit, ...queued };
}
