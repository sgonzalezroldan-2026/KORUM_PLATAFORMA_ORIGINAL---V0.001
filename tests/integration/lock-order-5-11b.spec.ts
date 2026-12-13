import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from '@/core/entity/standing-rules';
import { completeSignature, requestSignature } from '@/core/security/double-check.service';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { imposeBreachDebt } from '@/services/admin/entity-breach-debts.service';
import { decideSuspendedFunds, suspendEntity } from '@/services/admin/entity-standing.service';
import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import type { SplitTransferRequest } from '@/services/payments/payment-provider';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout, executeApprovedPayout } from '@/services/payments/split-transfer.service';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, openedPayload, table, TEST_HMAC_SECRET, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.11b (P18 (10) (b), QA-PAY16) · el orden de los bloqueos, contra PostgreSQL real.
 *
 * Las operaciones de dinero que bloquean una iniciativa y su entidad lo hacen siempre en el mismo orden: **primero la iniciativa y después la entidad** (con las deudas,
 * si las hay, en medio). Aprobar una liquidación de campaña o del Fondo, y sus entregas automáticas, ya lo hacían así; cerrar una campaña al terminar su envío, la
 * decisión del Super-Admin sobre el dinero de una entidad suspendida y la devolución automática del día 78 bloqueaban antes la entidad. Si dos de ellas coincidían sobre
 * la misma campaña, PostgreSQL abortaba una (`40P01`).
 *
 * Cómo se prueba sin depender de la suerte: otra conexión retiene la fila de la iniciativa; la operación arranca y se queda esperando; mientras espera, la fila de la
 * entidad tiene que estar libre (`FOR NO KEY UPDATE NOWAIT`, el bloqueo que toma un `UPDATE`; los asientos solo toman `KEY SHARE` por sus claves ajenas, que no choca). Con el orden antiguo la operación ya tendría bloqueada la entidad y la sonda fallaría con `55P03`. Al soltar la
 * iniciativa, la operación termina bien.
 *
 * Necesita un PostgreSQL con varias conexiones (`TEST_DATABASE_URL`, como en la CI): con la base local de una sola conexión, la retención la dejaría sin turno.
 */

const realPostgres = Boolean(process.env.TEST_DATABASE_URL);
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-bloqueos' };
let db: KorumPrismaClient;
let holder: KorumPrismaClient;
let prober: KorumPrismaClient;
let mock: MockPaycometProvider;

beforeAll(async () => {
  db = createTestClient();
  holder = createTestClient();
  prober = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), holder.$disconnect(), prober.$disconnect()]);
});

interface Hold {
  /** La sesión de PostgreSQL que retiene la fila. */
  pid: number;
  release: () => Promise<void>;
}
/** Las retenciones abiertas: una prueba que falla a medias no deja ninguna viva para la siguiente. */
const holds: Hold[] = [];

afterEach(async () => {
  await Promise.all(holds.splice(0).map((hold) => hold.release()));
});

/** Retiene la fila de una iniciativa en otra conexión hasta que se suelta, con el bloqueo que toma un `UPDATE`. */
async function holdInitiative(initiativeId: number): Promise<Hold> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: (pid: number) => void;
  const isLocked = new Promise<number>((resolve) => (locked = resolve));
  const done = holder.$transaction(
    async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM ${table('Initiative')} WHERE "id" = $1 FOR NO KEY UPDATE`, initiativeId);
      const [row] = await tx.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid');
      locked(row!.pid);
      await released;
    },
    { maxWait: 10_000, timeout: 60_000 }
  );
  const hold: Hold = {
    pid: await isLocked,
    release: async () => {
      release();
      await done;
    }
  };
  holds.push(hold);
  return hold;
}

/** Espera a que alguna sesión esté bloqueada **por esta retención** (la operación ya llegó a la iniciativa retenida), no por otra cosa. */
async function waitUntilBlockedBy(hold: Hold): Promise<void> {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const [row] = await prober.$queryRawUnsafe<Array<{ waiting: number }>>('SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', hold.pid);
    if ((row?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('La operación no llegó a esperar la fila de la iniciativa');
}

/** `true` si la fila de la entidad está libre ahora mismo; `false` si otra transacción la tiene bloqueada (`55P03`). */
async function organizationIsFree(organizationId: string): Promise<boolean> {
  try {
    await prober.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM ${table('Organization')} WHERE "id" = $1 FOR NO KEY UPDATE NOWAIT`, organizationId);
    });
    return true;
  } catch (error) {
    const text = `${(error as { message?: string }).message ?? ''} ${JSON.stringify((error as { meta?: unknown }).meta ?? {})}`;
    if (/55P03|could not obtain lock/i.test(text)) return false;
    throw error;
  }
}

const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor: true });

async function team() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, [{ organizationId: organization.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: organization.id, role: 'COSIGNER' }]) };
}

let sequence = 0;
async function reached(organizationId: string) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 3_000, bracketFeeCents: 200, gatewayFeeCents: 100 });
  for (let i = 0; i < 3; i += 1) {
    sequence += 1;
    const contribution = await db.contribution.create({
      data: {
        organizationId,
        initiativeId: initiative.id,
        fiscalYear: 2026,
        type: 'DONATION',
        amountCents: 1_000,
        totalChargedCents: 1_000,
        paymentMethod: 'BIZUM',
        paycometOrder: uniqueId('ORD'),
        status: 'PENDING',
        guestEmail: `${uniqueId('familia')}@pruebas.example`,
        createdAt: new Date(Date.now() - (1_000 - sequence) * 60_000)
      }
    });
    const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: contribution.paycometOrder!, amountCents: 1_000 });
    expect(await handlePaymentWebhook(db, mock, rawBody, contentType)).toEqual({ status: 200, outcome: 'PROCESSED' });
  }
  await closeReachedNow(db, initiative.id);
  return initiative;
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}

async function approvedPayout() {
  const context = await team();
  const initiative = await reached(context.organization.id);
  const { payoutId } = await requestCampaignPayout(db, { secret: TEST_HMAC_SECRET }, context.director, context.organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true });
  await completeSignature(db, TEST_HMAC_SECRET, context.director, await linkFor(context.director.userId));
  await completeSignature(db, TEST_HMAC_SECRET, context.cosigner, await linkFor(context.cosigner.userId));
  await approvePayout(db, payoutId, TEST_HMAC_SECRET);
  return { ...context, initiative, payoutId };
}

const suspend = async (organizationId: string, actor: Awaited<ReturnType<typeof verifiedSuperadmin>>['actor']) => {
  await suspendEntity(db, actor, { organizationId, reason: 'FRAUD', facts: 'Cobros que sus titulares no reconocen en varias campañas.' });
  return db.organizationSuspension.findFirstOrThrow({ where: { organizationId, liftedAt: null } });
};

describe.skipIf(!realPostgres)('QA-PAY16 · primero la iniciativa y después la entidad', () => {
  it('cerrar una campaña al terminar su envío no bloquea la entidad mientras espera la iniciativa', async () => {
    const { organization, initiative, payoutId } = await approvedPayout();
    const pending = await db.escrowPayoutSplit.count({ where: { payoutId, status: 'PENDING' } });
    expect(pending).toBeGreaterThan(0);
    let sent = 0;
    let hold: Hold | null = null;
    // Al enviar el último reparto, otra conexión retiene la iniciativa: lo siguiente que hace la ejecución es cerrar la campaña.
    const provider = Object.assign(Object.create(mock) as MockPaycometProvider, {
      splitTransfer: async (request: SplitTransferRequest) => {
        const result = await mock.splitTransfer(request);
        sent += 1;
        if (sent === pending) hold = await holdInitiative(initiative.id);
        return result;
      }
    });
    const execution = executeApprovedPayout(db, provider, payoutId);
    await expect.poll(() => hold !== null, { timeout: 15_000 }).toBe(true);
    await waitUntilBlockedBy(hold!);
    expect(await organizationIsFree(organization.id)).toBe(true);
    await hold!.release();
    expect(await execution).toMatchObject({ status: 'EXECUTED' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('CLOSED');
  });

  it('decidir el dinero de una entidad suspendida no bloquea la entidad mientras espera la iniciativa', async () => {
    const { organization } = await team();
    const initiative = await reached(organization.id);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    const hold = await holdInitiative(initiative.id);
    const decision = decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'REFUND' });
    await waitUntilBlockedBy(hold);
    expect(await organizationIsFree(organization.id)).toBe(true);
    await hold.release();
    await expect(decision).resolves.toMatchObject({ detail: expect.any(String) });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('REFUNDING');
  });

  it('la devolución automática del día 78 no bloquea la entidad mientras espera la iniciativa', async () => {
    const { organization } = await team();
    const now = new Date();
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', raisedCents: 0, firstPayinAt: addDays(now, -78) });
    const { actor } = await verifiedSuperadmin(db, now, 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    const hold = await holdInitiative(initiative.id);
    const lifecycle = runEntityLifecycle(db, now, 500);
    await waitUntilBlockedBy(hold);
    expect(await organizationIsFree(organization.id)).toBe(true);
    await hold.release();
    await lifecycle;
    expect(await db.suspensionFundsDecision.findUniqueOrThrow({ where: { suspensionId_initiativeId: { suspensionId: suspension.id, initiativeId: initiative.id } } })).toMatchObject({ choice: 'REFUND', decidedById: null });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('CANCELLED');
  });

  it('poner una deuda por incumplimiento no bloquea la entidad mientras espera la iniciativa (el mismo orden que la liquidación y el cierre)', async () => {
    const { organization } = await team();
    const initiative = await createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 3_000 });
    const { actor } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const hold = await holdInitiative(initiative.id);
    const imposing = imposeBreachDebt(db, actor, organization.id, { initiativeId: initiative.id, reason: 'OTHER_BREACH', amountCents: 5_000, explanation: 'La entidad usó los datos de las familias para fines ajenos a la campaña publicada.', knownDebts: 0 }, new Date());
    await waitUntilBlockedBy(hold);
    expect(await organizationIsFree(organization.id)).toBe(true);
    await hold.release();
    await expect(imposing).resolves.toBeDefined();
    expect(await db.entityDebt.count({ where: { initiativeId: initiative.id, origin: 'BREACH' } })).toBe(1);
  });
});

describe('P18 (10) · pedir la firma varias veces a la vez (requestSignature)', () => {
  it('tres peticiones simultáneas de la misma persona dejan un solo enlace vivo, y solo ese firma', async () => {
    const { organization, director } = await team();
    const initiative = await reached(organization.id);
    const { payoutId } = await requestCampaignPayout(db, { secret: TEST_HMAC_SECRET }, director, organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true });
    const target = { targetType: 'ESCROW_PAYOUT' as const, payoutId };
    await Promise.all([0, 1, 2].map(() => requestSignature(db, TEST_HMAC_SECRET, director, organization.id, target)));
    const open = await db.doubleCheckChallenge.findMany({ where: { payoutId, signerUserId: director.userId, consumedAt: null, revokedAt: null }, select: { id: true } });
    expect(open).toHaveLength(1);
    // Cada petición mandó su correo y anuló el anterior: solo queda uno por enviar, el del enlace vivo.
    const pending = await db.outboxMessage.findMany({ where: { templateKey: 'doubleCheck.pending', userId: director.userId, status: { in: ['PENDING', 'SENDING', 'FAILED', 'SENT'] } }, orderBy: { id: 'desc' } });
    expect(pending).toHaveLength(1);
    expect(await completeSignature(db, TEST_HMAC_SECRET, director, openedPayload(pending[0]!) as { token: string; otp: string })).toMatchObject({ status: 'SIGNED' });
  });
});
