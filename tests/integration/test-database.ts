import { CONSOLE_CONFIDENTIALITY_VERSION } from '@/core/admin/console-confidentiality';
import { inject } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { academicYearFor } from '@/core/finance/academic-year';
import { quarterOf } from '@/core/ideas/idea-conversion';
import { createKeyring } from '@/core/security/crypto';
import { markSessionReauthenticated, verifySuperadminSession } from '@/core/security/verified-actor';
import type { SessionActor } from '@/repositories/tenant-guard';
import { openOutboxPayload } from '@/core/security/outbox-secret-seal';
import { createPrismaClient, type KorumPrismaClient } from '@/lib/prisma';
import { PreviewEmailProvider } from '@/services/email/preview-email-provider';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { closeReachedCampaign, closeWithSelfBoost } from '@/services/payments/goal-reached';
import { selfBoostAtClose } from '@/core/finance/self-boost';
import { inTransaction } from '@/lib/db';
import { TEST_SCHEMA } from './test-schema';
import { computeStudioBoard } from '@/core/studio/studio-board';
import type { StudioDraft } from '@/core/studio/studio-draft';
import { tariffTermsOf, type TariffTerms } from '@/core/studio/tariff-terms';
import { loadFreshStudioContext } from '@/repositories/studio.repository';

export { TEST_SCHEMA };

/**
 * Cliente de la aplicación (con la extensión de solo-alta) apuntando al esquema de pruebas.
 * Con la base local de `npm run db:dev` (PGlite: un único proceso PostgreSQL para todas las conexiones), varias conexiones
 * simultáneas mezclan sus mensajes de protocolo (`08P01`), así que se usa una sola: las operaciones concurrentes se
 * solapan sentencia a sentencia y las ramas de carrera se siguen ejercitando. Con un PostgreSQL real (`TEST_DATABASE_URL`,
 * como en la CI) se usa el pool completo y la concurrencia es real.
 */
/**
 * Con la base local sin Docker (una sola conexión) las transacciones simultáneas se ponen en cola: el límite de 2 s que Prisma da para
 * conseguir conexión es de un servidor con pool, no de este. Con PostgreSQL real (`TEST_DATABASE_URL`) se dejan los valores de producción.
 */
export function createTestClient(): KorumPrismaClient {
  const realPostgres = Boolean(process.env.TEST_DATABASE_URL);
  return createPrismaClient({ connectionString: inject('testDatabaseUrl'), schema: TEST_SCHEMA, keyring: () => TEST_KEYRING, maxConnections: realPostgres ? undefined : 1, ...(realPostgres ? {} : { transactionOptions: { maxWait: 60_000, timeout: 120_000 } }) });
}

/**
 * El payload de un email de la bandeja con sus secretos abiertos: desde el Sprint 5.11a, el enlace, el código o el token de un email se guardan cifrados
 * (`outbox-secret-seal.ts`) y una prueba que los necesita (para firmar, votar o pedir una devolución) los abre con el llavero de las pruebas.
 */
export function openedPayload(message: { templateKey: string; idempotencyKey: string; payloadJson: unknown }): unknown {
  return openOutboxPayload(TEST_KEYRING, message);
}

/** Llavero de las pruebas: una clave fija de 32 bytes, versión 1. */
export const TEST_KEYRING = createKeyring({ version: 1, key: Buffer.alloc(32, 9).toString('base64') });
export const TEST_HMAC_SECRET = 'integration-data-hmac-secret-0123456789';

/** Dependencias de las tareas que no mueven dinero: los proveedores de pago y facturación fallan si alguien los usa. */
export const testJobDeps = () => ({
  storageProvider: () => new MemoryStorage(),
  keyring: () => TEST_KEYRING,
  hmacSecret: () => TEST_HMAC_SECRET,
  outbox: {
    keyring: () => TEST_KEYRING,
    provider: async () => new PreviewEmailProvider({ writeFiles: false }),
    sender: async () => ({ fromAddress: 'no-responder@korum.test', fromName: 'KORUM' }),
    appUrl: () => 'https://korum.test',
    qrSecret: () => 'integration-qr-hmac-secret-0123456789ab'
  }
});

/** Nombre de tabla cualificado para el SQL escrito a mano de las pruebas. */
export const table = (name: string) => `"${TEST_SCHEMA}"."${name}"`;

let sequence = 0;

/** Identificador único por prueba: las pruebas no se limpian entre sí (el libro mayor no admite borrados). */
export function uniqueId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${sequence.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Entidad en modo publicidad (Sprint 5.16a), con la declaración de que puede facturar con IVA: la que modera a sus comercios y les da distintivo. Las
 * entidades nuevas empiezan en donación (decisión 23).
 */
export const ADVERTISING_MODE = { sponsorMode: 'ADVERTISING', sponsorVatDeclaredAt: new Date('2026-01-01T00:00:00Z'), sponsorVatDeclaredById: 'user-de-pruebas' } as const;

export function createOrganization(db: KorumPrismaClient, overrides: Partial<Prisma.OrganizationUncheckedCreateInput> = {}) {
  const id = uniqueId('org');
  return db.organization.create({
    data: {
      id,
      slug: id,
      name: 'CEIP de pruebas',
      legalName: 'AFA CEIP de pruebas',
      legalForm: 'PARENTS_ASSOCIATION',
      centerOwnership: 'PUBLIC',
      province: 'Barcelona',
      walletId: `WLT-${id}`,
      ...overrides
    }
  });
}

export function createUser(db: KorumPrismaClient, overrides: Partial<Prisma.UserUncheckedCreateInput> = {}) {
  const id = uniqueId('user');
  const email = `${id}@pruebas.example`;
  // Un Super-Admin de pruebas nace con el compromiso de confidencialidad de la consola aceptado (decisión 94), salvo que la prueba diga otra cosa.
  const confidentiality = overrides.isSuperadmin && overrides.consoleConfidentialityVersion === undefined ? { consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION, consoleConfidentialityAcceptedAt: new Date() } : {};
  return db.user.create({ data: { id, name: 'Persona de pruebas', email, canonicalEmail: email, emailVerified: true, ...confidentiality, ...overrides } });
}

/** Curso en marcha (`AAAA-AAAA`) según el reloj: las pruebas no fijan un curso del calendario (Sprint 5.7). */
export const currentCourse = (now: Date = new Date()) => academicYearFor(now);

export function createInitiative(db: KorumPrismaClient, organizationId: string, overrides: Partial<Prisma.InitiativeUncheckedCreateInput> = {}) {
  const closesAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  return db.initiative.create({
    data: {
      walletEscrowId: uniqueId('WLT-ESC'),
      organizationId,
      academicYear: currentCourse(),
      title: 'Toldos para el patio',
      category: 'Patios y Deporte',
      stage: 'Recaudando',
      status: 'BUDGETING',
      closesAt,
      quarter: quarterOf(closesAt),
      goalCents: 583_300,
      description: 'Iniciativa creada por las pruebas de integración',
      // «KORUM cubre la pasarela» va siempre con su fecha (decisión 174, CHECK de la base): la prueba que la pone no tiene que acordarse.
      ...(overrides.absorbsGatewayCostByKorum && overrides.gatewayCoveredAt === undefined ? { gatewayCoveredAt: new Date() } : {}),
      ...overrides
    }
  });
}

/**
 * Desde el Sprint 5.17b una campaña con presupuesto que llega a su meta sigue recaudando hasta su fecha (decisión 68): para liquidarla en una prueba se cierra como lo
 * haría su fecha (`CAMPAIGN_EXPIRY`), sin mover el reloj de las demás campañas de la base compartida. Devuelve si se cerró.
 */
export function closeReachedNow(db: KorumPrismaClient, initiativeId: number, now: Date = new Date(), hmacSecret?: () => string): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    const { organizationId } = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { organizationId: true } });
    return closeReachedCampaign(tx, { id: initiativeId, organizationId }, now, { kind: 'DEADLINE' }, hmacSecret);
  });
}

/**
 * Cierra en su fecha una campaña con el Auto-Impulso armado (Sprint 5.21, decisión 239), como haría `CAMPAIGN_EXPIRY` cuando ya no entra ningún pago, sin mover el
 * reloj de las demás campañas de la base compartida: si lo que falta cabe en su tope, la completa con la bonificación. Devuelve si la aplicó.
 */
export function closeWithSelfBoostNow(db: KorumPrismaClient, initiativeId: number, now: Date = new Date()): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    await tx.initiative.updateMany({ where: { id: initiativeId }, data: { ticketsHeld: { increment: 0 } } });
    const initiative = await tx.initiative.findUniqueOrThrow({
      where: { id: initiativeId },
      select: { organizationId: true, format: true, status: true, raisedCents: true, goalCents: true, bracketFeeCents: true, gatewayFeeCents: true, gatewayVatOnTop: true, absorbsGatewayCostByKorum: true, selfBoostArmedAt: true }
    });
    if (initiative.status !== 'FUNDRAISING') return false;
    const boost = selfBoostAtClose({ ...initiative, armed: initiative.selfBoostArmedAt !== null, suspended: false });
    if (boost.kind !== 'APPLY') return false;
    return closeWithSelfBoost(tx, { id: initiativeId, organizationId: initiative.organizationId, raisedCents: initiative.raisedCents, goalCents: initiative.goalCents }, boost, now);
  });
}

/**
 * Super-Admin con 2FA y una sesión que superó el TOTP hace un minuto respecto a `now`: lo que emite la capa de sesión (Sprint 3.2) para las
 * operaciones que exigen un `VerifiedSuperadminActor` (ajustes, secretos, resoluciones manuales de dinero y facturas).
 */
export async function verifiedSuperadmin(db: KorumPrismaClient, now: Date = new Date(), operation = 'test.operation') {
  const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
  const session = await db.session.create({ data: { id: uniqueId('ses'), token: uniqueId('tok'), userId: admin.id, expiresAt: new Date(now.getTime() + 3_600_000) } });
  await markSessionReauthenticated(db, session.id, { secondFactor: true }, new Date(now.getTime() - 60_000));
  const actor = await verifySuperadminSession(db, { userId: admin.id, sessionId: session.id, operation }, now);
  return { admin, session, actor };
}

const signerCache = new Map<string, SessionActor>();

/**
 * Una persona firmante **de verdad** (usuaria con su fila de cargo en la entidad), una por entidad y cargo. `setGatePin` vuelve a comprobar el cargo en la base de datos
 * dentro de la transacción (auditoría de seguridad del 5.2, H1): un actor inventado, sin fila, ya no basta.
 */
export async function signerOf(db: KorumPrismaClient, organizationId: string, role: 'DIRECTOR' | 'COSIGNER' = 'DIRECTOR'): Promise<SessionActor> {
  const key = `${organizationId}:${role}`;
  const cached = signerCache.get(key);
  if (cached) return cached;
  // Si la entidad ya tiene a esa persona (la prueba la creó), se usa: no se añade una firmante más que cambiaría quién recibe los avisos.
  const existing = await db.organizationMember.findFirst({ where: { organizationId, role }, select: { userId: true } });
  const userId = existing?.userId ?? (await (async () => { const user = await createUser(db, { twoFactorEnabled: true }); await db.organizationMember.create({ data: { organizationId, userId: user.id, role } }); return user.id; })());
  const actor: SessionActor = { kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true };
  signerCache.set(key, actor);
  return actor;
}

/**
 * Lo que manda el Estudio al publicar desde el Sprint 5.18 (decisión 87): la casilla de las condiciones económicas marcada y las condiciones que enseñó la
 * pizarra, calculadas aquí igual que en la pantalla, con las reglas y los cupos de la base de datos. Desde el Sprint 5.19 (decisión 150), también la casilla del
 * compromiso de destinar lo recaudado solo a lo que describe la campaña, el evento o la venta.
 */
export async function withAcceptedTerms<T extends { draft: StudioDraft }>(db: KorumPrismaClient, organizationId: string, payload: T, now: Date = new Date()): Promise<T & { tariffAccepted: true; expectedTerms: TariffTerms; purposeCommitment: true }> {
  const context = await loadFreshStudioContext(db, organizationId, now);
  return { ...payload, tariffAccepted: true, purposeCommitment: true, expectedTerms: tariffTermsOf(context, payload.draft, computeStudioBoard(context, payload.draft)) };
}
