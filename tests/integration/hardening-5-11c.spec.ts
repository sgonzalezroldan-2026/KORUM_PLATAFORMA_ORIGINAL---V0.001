import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unlinkExpiredActors } from '@/core/privacy/retention-unlink';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { createPayout } from './payout-fixtures';
import { createInitiative, createOrganization, createTestClient, createUser, table, uniqueId } from './test-database';

/**
 * Sprint 5.11c (P18 (10) (a), QA-SEC17 y QA-PAY16) · toda liquidación nace esperando firmas, contra PostgreSQL real.
 *
 * Las guardas de los cambios ya exigían firmas, la confirmación del destino o la marca de una salida sin firmas para aprobar; pero quien escribiera en la base
 * por fuera de la aplicación podía crearla ya aprobada, enviándose o enviada. Ahora la base lo impide al crearla, también hacia un proveedor (decisión 36).
 */

let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

async function reachedCampaign() {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
  const initiative = await createInitiative(db, organization.id, { status: 'GOAL_REACHED' });
  return { organization, initiative };
}

/** Número de pedido de un pago desde el panel, distinto en cada ejecución. */
const order = () => `KE${randomBytes(8).toString('hex').toUpperCase()}`;

const insertPayout = (organizationId: string, initiativeId: number, extra: string, values: string) =>
  db.$executeRawUnsafe(
    `INSERT INTO ${table('EscrowPayout')} ("organizationId", "initiativeId", "destinationType", "beneficiaryName", "netPaidCents", "korumFeeSettledCents", "purposeConfirmedAt"${extra}) VALUES ($1, $2, 'ORGANIZATION', 'Entidad', 1000, 100, now()${values})`,
    organizationId,
    initiativeId
  );

describe('QA-SEC17 · una liquidación de campaña nace esperando firmas', () => {
  it('no se crea ya aprobada, enviándose, enviada, fallida, con cuenta destino o con referencia de transferencia', async () => {
    const { organization, initiative } = await reachedCampaign();
    for (const status of ['APPROVED', 'PROCESSING', 'FAILED', 'EXECUTED']) {
      await expect(insertPayout(organization.id, initiative.id, ', "status", "approvedAt"', `, '${status}', now()`)).rejects.toThrow(/nace esperando firmas/);
    }
    await expect(insertPayout(organization.id, initiative.id, ', "approvedAt"', ', now()')).rejects.toThrow(/nace esperando firmas/);
    await expect(insertPayout(organization.id, initiative.id, ', "executedAt"', ', now()')).rejects.toThrow(/nace esperando firmas/);
    await expect(insertPayout(organization.id, initiative.id, ', "destinationSplitId"', ", 'split-a-mano'")).rejects.toThrow(/nace esperando firmas/);
    await expect(insertPayout(organization.id, initiative.id, ', "paycometTransferId"', ", 'TRF-a-mano'")).rejects.toThrow(/nace esperando firmas/);
    expect(await db.escrowPayout.count({ where: { initiativeId: initiative.id } })).toBe(0);
  });

  it('una nueva hacia un proveedor no nace, ni siquiera esperando firmas (decisión 36)', async () => {
    const { organization, initiative } = await reachedCampaign();
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO ${table('EscrowPayout')} ("organizationId", "initiativeId", "destinationType", "beneficiaryName", "netPaidCents", "korumFeeSettledCents", "beneficiaryIbanEnc", "providerCifEnc", "beneficiaryKeyVersion", "beneficiaryDigest") VALUES ($1, $2, 'PROVIDER', 'Proveedor', 1000, 100, 'cifrado', 'cifrado', 1, 'huella')`,
        organization.id,
        initiative.id
      )
    ).rejects.toThrow(/solo va a la cuenta de la entidad/);
  });

  it('esperando firmas sí nace, también con la marca de un cierre por el cargo o por la deuda; y sigue aprobándose por sus pasos', async () => {
    const { organization, initiative } = await reachedCampaign();
    expect(
      await db.$executeRawUnsafe(
        `INSERT INTO ${table('EscrowPayout')} ("organizationId", "initiativeId", "destinationType", "beneficiaryName", "netPaidCents", "korumFeeSettledCents", "debtCollectedCents", "closedByDebtAt") VALUES ($1, $2, 'ORGANIZATION', 'Entidad', 0, 100, 900, now())`,
        organization.id,
        initiative.id
      )
    ).toBe(1);
    const other = await createInitiative(db, organization.id, { status: 'GOAL_REACHED' });
    const executed = await createPayout(db, { organizationId: organization.id, initiativeId: other.id, destinationType: 'ORGANIZATION', beneficiaryName: 'Entidad', netPaidCents: 1_000, korumFeeSettledCents: 100, purposeConfirmedAt: new Date(), status: 'EXECUTED', destinationSplitId: 'split-entidad', approvedAt: new Date(), executedAt: new Date() });
    expect(executed).toMatchObject({ status: 'EXECUTED', destinationSplitId: 'split-entidad', approvedAt: expect.any(Date), executedAt: expect.any(Date) });
  });
});

describe('QA-SEC17 · una liquidación del Fondo de actividades nace esperando su aprobación', () => {
  it('no se crea aprobada, enviada, anulada ni con cuenta destino; esperando, sí', async () => {
    const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
    const requester = await createUser(db);
    const insertFund = (extra: string, values: string) =>
      db.$executeRawUnsafe(`INSERT INTO ${table('ActivityFundPayout')} ("organizationId", "amountCents", "purpose", "requestedById"${extra}) VALUES ($1, 5000, 'Material del curso para el equipo', $2${values})`, organization.id, requester.id);
    for (const status of ['APPROVED', 'PROCESSING', 'FAILED', 'EXECUTED']) {
      await expect(insertFund(', "status", "approvedAt"', `, '${status}', now()`)).rejects.toThrow(/nace esperando su aprobación/);
    }
    await expect(insertFund(', "status", "cancelledAt", "cancelReason"', ", 'CANCELLED', now(), 'AUTO_DELIVERY'")).rejects.toThrow(/nace esperando su aprobación/);
    await expect(insertFund(', "destinationSplitId"', ", 'split-a-mano'")).rejects.toThrow(/nace esperando su aprobación/);
    await expect(insertFund(', "executedAt"', ', now()')).rejects.toThrow(/nace esperando su aprobación/);
    expect(await insertFund('', '')).toBe(1);
  });
});

describe('N45 · quién hizo algo deja de estar unido a su cuenta a los 6 años desde el cierre del ejercicio', () => {
  it('la purga vacía quién cambió la fecha, pidió o retiró un servicio o pagó desde el panel; lo reciente y lo pendiente se quedan', async () => {
    const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING' });
    const person = await createUser(db);
    const old = new Date(Date.UTC(2018, 2, 1));
    const recent = new Date();
    // Filas antiguas, escritas con las guardas apagadas solo en esta transacción (las guardas no dejan fechar hacia atrás); la purga corre con ellas puestas.
    const ids = await inTransaction(db, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      const reschedule = await tx.eventReschedule.create({ data: { initiativeId: initiative.id, previousDate: old, newDate: new Date(Date.UTC(2018, 3, 1)), refundUntil: new Date(Date.UTC(2018, 3, 15)), createdById: person.id, createdAt: old } });
      const fresh = await tx.eventReschedule.create({ data: { initiativeId: initiative.id, previousDate: recent, newDate: new Date(recent.getTime() + 86_400_000), refundUntil: new Date(recent.getTime() + 14 * 86_400_000), createdById: person.id } });
      const amounts = { baseCents: 1_000, vatCents: 210, totalCents: 1_210 };
      const withdrawn = await tx.korumServiceRequest.create({ data: { organizationId: organization.id, concept: 'Taller antiguo', ...amounts, status: 'WITHDRAWN', withdrawnAt: old, withdrawExplanation: 'Ya no hace falta', createdById: person.id, withdrawnById: person.id, createdAt: old } });
      const paid = await tx.korumServiceRequest.create({ data: { organizationId: organization.id, concept: 'Taller pagado', ...amounts, status: 'PAID', paidAt: old, createdById: person.id, createdAt: old } });
      const open = await tx.korumServiceRequest.create({ data: { organizationId: organization.id, concept: 'Taller pendiente', ...amounts, createdById: person.id, createdAt: old } });
      const failed = await tx.entityDebtPayment.create({ data: { organizationId: organization.id, paycometOrder: order(), paymentMethod: 'CARD', amountCents: 500, status: 'FAILED', failedAt: old, payerUserId: person.id, createdAt: old } });
      const completed = await tx.entityDebtPayment.create({ data: { organizationId: organization.id, paycometOrder: order(), paymentMethod: 'BIZUM', amountCents: 700, status: 'COMPLETED', appliedCents: 700, completedAt: old, paycometAuthCode: 'AUT-ANTIGUA', payerUserId: person.id, createdAt: old } });
      const abandoned = await tx.entityDebtPayment.create({ data: { organizationId: organization.id, paycometOrder: order(), paymentMethod: 'CARD', amountCents: 500, payerUserId: person.id, createdAt: old } });
      const pending = await tx.entityDebtPayment.create({ data: { organizationId: organization.id, paycometOrder: order(), paymentMethod: 'CARD', amountCents: 500, payerUserId: person.id } });
      return { reschedule: reschedule.id, fresh: fresh.id, withdrawn: withdrawn.id, paid: paid.id, open: open.id, failed: failed.id, completed: completed.id, abandoned: abandoned.id, pending: pending.id };
    });

    expect(await unlinkExpiredActors(db, new Date(), 500)).toBeGreaterThanOrEqual(1);
    expect((await db.eventReschedule.findUniqueOrThrow({ where: { id: ids.reschedule } })).createdById).toBeNull();
    expect((await db.eventReschedule.findUniqueOrThrow({ where: { id: ids.fresh } })).createdById).toBe(person.id);
    expect(await db.korumServiceRequest.findUniqueOrThrow({ where: { id: ids.withdrawn }, select: { createdById: true, withdrawnById: true, withdrawExplanation: true } })).toEqual({ createdById: null, withdrawnById: null, withdrawExplanation: 'Ya no hace falta' });
    expect(await db.korumServiceRequest.findUniqueOrThrow({ where: { id: ids.paid }, select: { createdById: true, status: true } })).toEqual({ createdById: null, status: 'PAID' });
    expect((await db.korumServiceRequest.findUniqueOrThrow({ where: { id: ids.open } })).createdById).toBe(person.id);
    expect(await db.entityDebtPayment.findUniqueOrThrow({ where: { id: ids.failed }, select: { payerUserId: true, amountCents: true } })).toEqual({ payerUserId: null, amountCents: 500 });
    expect(await db.entityDebtPayment.findUniqueOrThrow({ where: { id: ids.completed }, select: { payerUserId: true, appliedCents: true, status: true } })).toEqual({ payerUserId: null, appliedCents: 700, status: 'COMPLETED' });
    // Un pago que se quedó sin terminar hace años también se suelta; el que se está pagando ahora, no.
    expect((await db.entityDebtPayment.findUniqueOrThrow({ where: { id: ids.abandoned } })).payerUserId).toBeNull();
    expect((await db.entityDebtPayment.findUniqueOrThrow({ where: { id: ids.pending } })).payerUserId).toBe(person.id);

    // Las guardas solo dejan vaciarlas: no se cambia una cuenta por otra.
    const other = await createUser(db);
    await expect(db.eventReschedule.update({ where: { id: ids.reschedule }, data: { createdById: other.id } })).rejects.toThrow();
    await expect(db.korumServiceRequest.update({ where: { id: ids.withdrawn }, data: { withdrawnById: other.id } })).rejects.toThrow();
    await expect(db.entityDebtPayment.update({ where: { id: ids.failed }, data: { payerUserId: other.id } })).rejects.toThrow();
  });
});

describe('N45 · «KORUM cubre la pasarela»: su fecha solo cambia al ponerla o quitarla', () => {
  it('con la marca puesta, la fecha no se reescribe por fuera de la aplicación', async () => {
    const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET' });
    await db.initiative.update({ where: { id: initiative.id }, data: { absorbsGatewayCostByKorum: true, gatewayCoveredAt: new Date() } });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "gatewayCoveredAt" = now() - interval '3 days' WHERE "id" = $1`, initiative.id)).rejects.toThrow(/solo cambia al ponerla o quitarla/);
    await db.initiative.update({ where: { id: initiative.id }, data: { absorbsGatewayCostByKorum: false, gatewayCoveredAt: null } });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { absorbsGatewayCostByKorum: true, gatewayCoveredAt: true } })).toEqual({ absorbsGatewayCostByKorum: false, gatewayCoveredAt: null });
  });
});

describe('N45 · ficheros y documentos del titular: borrado el fichero a su plazo, la fila que queda deja de estar unida a una cuenta', () => {
  it('la purga vacía quién subió el fichero y de quién es el documento de identidad, solo con el fichero borrado; la guarda no deja nada más', async () => {
    const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
    const uploader = await createUser(db);
    const holder = await createUser(db);
    const file = (deletedAt: Date | null) =>
      db.fileAsset.create({ data: { bucket: 'private', objectKey: uniqueId('kyb/dni'), visibility: 'PRIVATE', purpose: 'KYB_DOCUMENT', mimeType: 'application/pdf', sizeBytes: 1_000, sha256: 'a'.repeat(64), organizationId: organization.id, uploadedById: uploader.id, deletedAt } });
    const gone = await file(new Date());
    const kept = await file(null);
    const document = (fileId: string) => db.kybDocument.create({ data: { organizationId: organization.id, kind: 'REPRESENTATIVE_ID', fileId, uploadedById: uploader.id, holder: 'OTHER_SIGNER', holderUserId: holder.id } });
    // El documento antiguo ya se sustituyó (solo hay uno vigente de cada tipo) y su fichero se borró a su plazo.
    const old = await document(gone.id);
    await db.kybDocument.update({ where: { id: old.id }, data: { replacedAt: new Date() } });
    const current = await document(kept.id);

    // Con el fichero aún guardado, ni siquiera vaciarla; y nunca cambiar una cuenta por otra.
    await expect(db.kybDocument.update({ where: { id: current.id }, data: { holderUserId: null } })).rejects.toThrow(/fichero ya borrado/);
    await expect(db.kybDocument.update({ where: { id: old.id }, data: { holderUserId: uploader.id } })).rejects.toThrow(/fichero ya borrado/);
    await expect(db.kybDocument.update({ where: { id: old.id }, data: { uploadedById: null, replacedAt: new Date() } })).rejects.toThrow(/fichero ya borrado/);

    expect(await unlinkExpiredActors(db, new Date(), 500)).toBeGreaterThanOrEqual(2);
    expect(await db.kybDocument.findUniqueOrThrow({ where: { id: old.id }, select: { uploadedById: true, holderUserId: true, holder: true } })).toEqual({ uploadedById: null, holderUserId: null, holder: 'OTHER_SIGNER' });
    expect(await db.kybDocument.findUniqueOrThrow({ where: { id: current.id }, select: { uploadedById: true, holderUserId: true } })).toEqual({ uploadedById: uploader.id, holderUserId: holder.id });
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: gone.id } })).uploadedById).toBeNull();
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: kept.id } })).uploadedById).toBe(uploader.id);
    // «La otra persona firmante» se sigue entregando con su cuenta.
    await expect(db.kybDocument.create({ data: { organizationId: organization.id, kind: 'REPRESENTATIVE_ID', fileId: (await file(null)).id, uploadedById: uploader.id, holder: 'OTHER_SIGNER', replacedAt: new Date() } })).rejects.toThrow(/se entrega con su cuenta/);
    // Lo de siempre sigue: un documento no se borra y solo se marca como sustituido una vez.
    await expect(db.kybDocument.delete({ where: { id: old.id } })).rejects.toThrow(/no se borra/);
    await db.kybDocument.update({ where: { id: current.id }, data: { replacedAt: new Date() } });
    await expect(db.kybDocument.update({ where: { id: current.id }, data: { replacedAt: new Date() } })).rejects.toThrow(/una vez/);
  });
});
