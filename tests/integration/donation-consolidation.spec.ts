import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import type { JobDeps } from '@/core/jobs/job-types';
import { purgeErasedNonDeclarableDonorData, purgeExpiredModel182Filings } from '@/core/privacy/retention-purge';
import { createKeyring, CRYPTO_CONTEXT, dataHmac, HMAC_PURPOSE, sealValue } from '@/core/security/crypto';
import { Model182FilingError } from '@/core/tax/model182-filing';
import { exportModel182, sealDonorTaxId, type Model182Request } from '@/core/tax/model182.service';
import { validateTaxId } from '@/core/tax/tax-id';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, testJobDeps, uniqueId } from './test-database';

/**
 * QA-FIS13 y QA-FIS14 (Sprint 5.22a): el donativo de una familia cuenta cuando su campaña se consigue y en el ejercicio en que se consigue (decisión 28); un
 * contracargo con la disputa ganada vuelve a contar (N36); el Modelo 182 admite una complementaria con solo quien faltaba y una sustitutiva con todos.
 */

const KEYRING = createKeyring({ version: 1, key: randomBytes(32).toString('base64') });
const keys = { keyring: KEYRING, hmacSecret: 'secreto-de-integracion-de-los-nif-0123456789' };
const mock = new MockPaycometProvider({ secrets: { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-5-22a' } });
let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

let nextCif = 3_000_000;
function validCif(): string {
  nextCif += 1;
  for (const control of '0123456789') {
    const cif = `G${nextCif}${control}`;
    if (validateTaxId(cif).valid) return cif;
  }
  throw new Error('Sin dígito de control');
}

const director = (organizationId: string): SessionActor => ({ kind: 'user', userId: uniqueId('user'), isSuperadmin: false, memberships: [{ organizationId, role: 'DIRECTOR' }] });
const request = (organizationId: string, extra: Partial<Model182Request> = {}): Model182Request => ({ organizationId, fiscalYear: 2026, contactPhone: '934000000', contactName: 'García Pérez Ana', ...extra });
const organization = () => createOrganization(db, { ley49: true, ley49VerifiedAt: new Date('2025-01-01'), legalName: 'Fundación de Pruebas', cif: validCif() });
const consolidated = (organizationId: string) => createInitiative(db, organizationId, { format: 'BUDGET', status: 'CLOSED', consolidatedAt: new Date('2026-06-01T10:00:00Z') });

type DonationInput = {
  amountCents: number;
  taxId?: string;
  fiscalYear?: number;
  status?: 'COMPLETED' | 'CHARGEBACK';
  createdAt?: Date;
  fullName?: string | null;
  provinceCode?: string | null;
  refundCause?: 'CAMPAIGN_FAILED';
  email?: string;
};

/** Un NIF que el checkout ya no aceptaría (datos antiguos o corregidos a mano): se cifra sin validarlo. */
function sealedWithoutValidation(taxId: string) {
  const { sealed, keyVersion } = sealValue(KEYRING, taxId, CRYPTO_CONTEXT.donorTaxId);
  return { donorTaxIdEnc: sealed, donorTaxIdHmac: dataHmac(keys.hmacSecret, HMAC_PURPOSE.donorTaxId, taxId), donorTaxIdKeyVersion: keyVersion };
}
function donation(organizationId: string, initiativeId: number, input: DonationInput) {
  return db.contribution.create({
    data: {
      organizationId,
      initiativeId,
      fiscalYear: input.fiscalYear ?? 2026,
      type: 'DONATION',
      amountCents: input.amountCents,
      guaranteeContributionCents: 0,
      totalChargedCents: input.amountCents,
      paymentMethod: 'CARD',
      paycometOrder: uniqueId('ORD'),
      status: input.status ?? 'COMPLETED',
      donorFullName: input.fullName === undefined ? 'García López, María' : input.fullName,
      donorProvinceCode: input.provinceCode === undefined ? '08' : input.provinceCode,
      ...(input.taxId === '12345678A' ? sealedWithoutValidation(input.taxId) : sealDonorTaxId(input.taxId ?? '12345678Z', keys)),
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      ...(input.refundCause ? { refundCause: input.refundCause } : {}),
      ...(input.email ? { canonicalEmail: input.email, guestEmail: input.email } : {})
    }
  });
}

async function chargebackCase(contribution: { id: number; organizationId: string; initiativeId: number; amountCents: number }, outcome: 'WON' | 'ASSUMED_BY_KORUM' | null) {
  const admin = await createUser(db, { isSuperadmin: true });
  const openedAt = new Date('2026-07-01T10:00:00Z');
  // Un caso nace abierto (guarda de la base) y se cierra después, como en «Contracargos».
  const opened = await db.chargebackCase.create({
    data: {
      contributionId: contribution.id,
      organizationId: contribution.organizationId,
      initiativeId: contribution.initiativeId,
      kind: 'SETTLED',
      chargedCents: contribution.amountCents,
      amountCents: contribution.amountCents,
      claimableCents: 0,
      chargedAt: openedAt,
      openedAt
    }
  });
  if (outcome === null) return opened;
  return db.chargebackCase.update({
    where: { id: opened.id },
    data: {
      status: 'RESOLVED',
      outcome,
      ...(outcome === 'ASSUMED_BY_KORUM' ? { korumReason: 'PLATFORM_ERROR' as const } : {}),
      explanation: 'Cierre de un contracargo en las pruebas del Sprint 5.22a.',
      resolvedAt: new Date('2026-08-01T10:00:00Z'),
      resolvedById: admin.id
    }
  });
}

const donorsOf = (content: string) => content.trimEnd().split('\r\n').slice(1).map((line) => line.slice(17, 26));

describe('QA-FIS13 · el donativo cuenta al conseguirse la campaña y en su ejercicio', () => {
  it('cerrada en su fecha, cuenta en el ejercicio de esa fecha aunque la tarea la procese después; cerrada al empezar el año, en el nuevo', async () => {
    const org = await organization();
    const lateDecember = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt: new Date('2025-12-31T22:30:00Z') });
    const newYear = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt: new Date('2025-12-31T23:30:00Z') });
    const december = await donation(org.id, lateDecember.id, { amountCents: 12_000, fiscalYear: 2025, createdAt: new Date('2025-11-15T10:00:00Z') });
    const january = await donation(org.id, newYear.id, { amountCents: 12_000, fiscalYear: 2025, createdAt: new Date('2025-11-15T10:00:00Z') });
    const processedAt = new Date('2026-01-01T09:00:00Z');
    expect(await closeReachedNow(db, lateDecember.id, processedAt)).toBe(true);
    expect(await closeReachedNow(db, newYear.id, processedAt)).toBe(true);

    // 23:30 de Madrid del 31 de diciembre: 2025. 00:30 de Madrid del 1 de enero: 2026.
    expect((await db.initiative.findUniqueOrThrow({ where: { id: lateDecember.id } })).consolidatedAt?.toISOString()).toBe('2025-12-31T22:30:00.000Z');
    expect((await db.contribution.findUniqueOrThrow({ where: { id: december.id } })).fiscalYear).toBe(2025);
    expect((await db.contribution.findUniqueOrThrow({ where: { id: january.id } })).fiscalYear).toBe(2026);
  });

  it('un cobro que el banco confirmó antes del cierre pero se asienta después cuenta en el ejercicio de la campaña, no en el del pago', async () => {
    const org = await organization();
    // Cierra a las 00:00:10 del 1 de enero en Madrid: la campaña se consigue en 2026.
    const closesAt = new Date('2025-12-31T23:00:10Z');
    const campaign = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt });
    await donation(org.id, campaign.id, { amountCents: 12_000, fiscalYear: 2025, createdAt: new Date('2025-11-15T10:00:00Z') });
    const late = await db.contribution.create({
      data: { organizationId: org.id, initiativeId: campaign.id, fiscalYear: 2025, type: 'DONATION', amountCents: 1_000, guaranteeContributionCents: 0, totalChargedCents: 1_000, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', createdAt: new Date('2025-12-31T22:00:00Z') }
    });
    expect(await closeReachedNow(db, campaign.id, new Date('2026-01-01T05:00:00Z'))).toBe(true);

    // El banco lo confirmó a las 23:59:50 del 31 de diciembre en Madrid, antes del cierre, y el aviso llega por la mañana: cuenta con su campaña, en 2026.
    const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: late.paycometOrder!, amountCents: 1_000, bankDateTime: formatBankDateTime(new Date('2025-12-31T22:59:50Z')) });
    expect(await handlePaymentWebhook(db, mock, rawBody, contentType, new Date('2026-01-01T06:00:00Z'))).toEqual({ status: 200, outcome: 'PROCESSED' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ status: 'COMPLETED', fiscalYear: 2026 });
  });
});

describe('QA-FIS14 · Modelo 182 con los donativos que cuentan', () => {
  it('lo de una campaña sin conseguir o reabierta por un contracargo no entra y se cuenta aparte', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    const pending = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING' });
    const reopened = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', consolidatedAt: new Date('2026-05-01T10:00:00Z') });
    await donation(org.id, reached.id, { amountCents: 1_000 });
    await donation(org.id, pending.id, { amountCents: 2_000, taxId: 'X1234567L' });
    await donation(org.id, reopened.id, { amountCents: 3_000, taxId: 'Y1234567X' });
    const file = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(donorsOf(file.content)).toEqual(['12345678Z']);
    expect(file.unresolved).toEqual({ contributions: 2, amountCents: 5_000 });
  });

  it('un contracargo con la disputa ganada vuelve a contar (N36); uno perdido, no', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    const won = await donation(org.id, reached.id, { amountCents: 4_000, status: 'CHARGEBACK' });
    const lost = await donation(org.id, reached.id, { amountCents: 5_000, status: 'CHARGEBACK', taxId: 'X1234567L' });
    await chargebackCase(won, 'WON');
    await chargebackCase(lost, 'ASSUMED_BY_KORUM');
    const file = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(donorsOf(file.content)).toEqual(['12345678Z']);
    expect(file.totalCents).toBe(4_000);
  });

  it('complementaria con solo quien faltaba, también frente a otras complementarias; si cambió alguien ya declarado, sustitutiva con todos', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000 });
    const first = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(first.declarationNumber).toBe('1822026000001');
    expect(first.content.slice(120, 122)).toBe('  ');

    await donation(org.id, reached.id, { amountCents: 2_000, taxId: 'X1234567L' });
    const complementary = await exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: first.declarationNumber }));
    expect(complementary.declarationNumber).toBe('1822026000002');
    expect(donorsOf(complementary.content)).toEqual(['X1234567L']);
    expect(complementary.content.slice(120, 135)).toBe(`C ${first.declarationNumber}`);
    expect(complementary.totalCents).toBe(2_000);

    // Nada que añadir sobre la normal y su complementaria, se cite la que se cite.
    for (const previous of [complementary.declarationNumber, first.declarationNumber]) {
      await expect(exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: previous }))).rejects.toMatchObject({ reason: 'NOTHING_TO_ADD' });
    }

    // Otra persona más y una segunda complementaria que vuelve a citar la normal: lleva solo a la nueva, no repite a la de la primera complementaria.
    await donation(org.id, reached.id, { amountCents: 3_000, taxId: 'Y1234567X' });
    const second = await exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: first.declarationNumber }));
    expect(donorsOf(second.content)).toEqual(['Y1234567X']);

    // Un donante ya declarado cambia de importe: la complementaria no sirve, la sustitutiva lleva a todos.
    await donation(org.id, reached.id, { amountCents: 500 });
    await expect(exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: complementary.declarationNumber }))).rejects.toMatchObject({ reason: 'DECLARED_CHANGED' });
    const substitute = await exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'SUBSTITUTE', previousDeclarationNumber: first.declarationNumber }));
    expect(donorsOf(substitute.content)).toEqual(['12345678Z', 'X1234567L', 'Y1234567X']);
    expect(substitute.content.slice(120, 135)).toBe(` S${first.declarationNumber}`);
    expect(substitute.totalCents).toBe(6_500);

    // Lo ya sustituido no se complementa: se complementa la sustitutiva.
    await expect(exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: second.declarationNumber }))).rejects.toMatchObject({ reason: 'PREVIOUS_SUPERSEDED' });
    await expect(exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: substitute.declarationNumber }))).rejects.toMatchObject({ reason: 'NOTHING_TO_ADD' });

    const filings = await db.model182Filing.findMany({ where: { organizationId: org.id }, orderBy: { id: 'asc' } });
    expect(filings.map((filing) => [filing.declarationNumber, filing.kind, filing.donorCount, filing.totalCents])).toEqual([
      ['1822026000001', 'NORMAL', 1, 1_000],
      ['1822026000002', 'COMPLEMENTARY', 1, 2_000],
      ['1822026000003', 'COMPLEMENTARY', 1, 3_000],
      ['1822026000004', 'SUBSTITUTE', 3, 6_500]
    ]);
    // Lo guardado no lleva el NIF en claro, y la auditoría tampoco el HMAC.
    expect(JSON.stringify(filings.map((filing) => filing.donorsJson))).not.toContain('12345678Z');
    const audits = await db.auditLog.findMany({ where: { action: 'tax.model182_exported', organizationId: org.id } });
    const hmacs = filings.flatMap((filing) => (filing.donorsJson as Array<{ h: string }>).map((donor) => donor.h));
    for (const audit of audits) for (const hmac of hmacs) expect(JSON.stringify(audit.metadataJson)).not.toContain(hmac);
  });

  it('una complementaria de una declaración que no se generó aquí, o un número ya usado, se rechazan sin guardar nada', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000 });
    await expect(exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'COMPLEMENTARY', previousDeclarationNumber: '1822026999999' }))).rejects.toBeInstanceOf(Model182FilingError);
    const first = await exportModel182(db, KEYRING, director(org.id), request(org.id, { declarationNumber: '1822026123456' }));
    expect(first.declarationNumber).toBe('1822026123456');
    await expect(exportModel182(db, KEYRING, director(org.id), request(org.id, { declarationNumber: '1822026123456' }))).rejects.toMatchObject({ reason: 'NUMBER_USED' });
    expect(await db.model182Filing.count({ where: { organizationId: org.id } })).toBe(1);
  });

  it('una sustitutiva de una declaración presentada fuera nunca recibe su mismo número', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000 });
    const substitute = await exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'SUBSTITUTE', previousDeclarationNumber: '1822026000001' }));
    expect(substitute.declarationNumber).toBe('1822026000002');
  });

  it('un número que otra declaración citó como anterior no se vuelve a asignar solo', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000 });
    const substitute = await exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'SUBSTITUTE', previousDeclarationNumber: '1822026000002' }));
    expect(substitute.declarationNumber).toBe('1822026000003');
    const next = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(next.declarationNumber).toBe('1822026000004');
    // Un número escrito a mano con el año de otro ejercicio tampoco se repite cuando llega ese ejercicio.
    await exportModel182(db, KEYRING, director(org.id), request(org.id, { kind: 'SUBSTITUTE', previousDeclarationNumber: next.declarationNumber, declarationNumber: '1822027000001' }));
    expect((await exportModel182(db, KEYRING, director(org.id), request(org.id, { fiscalYear: 2027 }))).declarationNumber).toBe('1822027000002');
  });

  it('dos descargas a la vez reciben números distintos', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000 });
    const [a, b] = await Promise.all([exportModel182(db, KEYRING, director(org.id), request(org.id)), exportModel182(db, KEYRING, director(org.id), request(org.id))]);
    expect(new Set([a.declarationNumber, b.declarationNumber]).size).toBe(2);
  });

  it('lo que la supresión conservó por una disputa abierta se borra si la disputa se pierde; si se gana, se conserva', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    // Sin email: así queda una donación tras la supresión de su persona.
    const lost = await donation(org.id, reached.id, { amountCents: 4_000, status: 'CHARGEBACK' });
    const won = await donation(org.id, reached.id, { amountCents: 4_000, status: 'CHARGEBACK', taxId: 'X1234567L' });
    const lostCase = await chargebackCase(lost, null);
    await chargebackCase(won, 'WON');
    const purge = async () => {
      while ((await purgeErasedNonDeclarableDonorData(db, 500)) > 0);
    };
    await purge();
    expect((await db.contribution.findUniqueOrThrow({ where: { id: lost.id } })).donorTaxIdEnc).not.toBeNull();
    await db.chargebackCase.update({ where: { id: lostCase.id }, data: { status: 'RESOLVED', outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: 'Disputa perdida en las pruebas del Sprint 5.22a.', resolvedAt: new Date('2026-08-01T10:00:00Z'), resolvedById: (await createUser(db, { isSuperadmin: true })).id } });
    await purge();
    expect(await db.contribution.findUniqueOrThrow({ where: { id: lost.id }, select: { donorTaxIdEnc: true, donorTaxIdHmac: true, donorFullName: true, donorProvinceCode: true } })).toEqual({ donorTaxIdEnc: null, donorTaxIdHmac: null, donorFullName: null, donorProvinceCode: null });
    expect((await db.contribution.findUniqueOrThrow({ where: { id: won.id } })).donorTaxIdEnc).not.toBeNull();
  });

  it('la purga borra las declaraciones guardadas de ejercicios vencidos y deja las vigentes', async () => {
    const org = await organization();
    const old = await db.model182Filing.create({ data: { organizationId: org.id, fiscalYear: 2024, declarationNumber: '1822024000001', kind: 'NORMAL', donorCount: 0, totalCents: 0, donorsJson: [] } });
    const current = await db.model182Filing.create({ data: { organizationId: org.id, fiscalYear: 2025, declarationNumber: '1822025000001', kind: 'NORMAL', donorCount: 0, totalCents: 0, donorsJson: [] } });
    // En 2031 ya venció el ejercicio 2024 (6 años desde su cierre), no el 2025.
    while ((await purgeExpiredModel182Filings(db, new Date('2031-06-01T10:00:00Z'), 500)) > 0);
    expect(await db.model182Filing.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await db.model182Filing.findUnique({ where: { id: current.id } })).not.toBeNull();
  });
});

describe('Sprint 5.22b · arreglos del Modelo 182 y del aviso del certificado (N130 y N131)', () => {
  it('el nombre y la provincia son del donante: una aportación sin ellos entra con los de otra suya (N131 (1)); quien nunca los dio queda fuera por aportación', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000, createdAt: new Date('2026-02-01T10:00:00Z') });
    await donation(org.id, reached.id, { amountCents: 2_000, fullName: null, provinceCode: null, createdAt: new Date('2026-03-01T10:00:00Z') });
    await donation(org.id, reached.id, { amountCents: 3_000, taxId: 'X1234567L', provinceCode: null });
    await donation(org.id, reached.id, { amountCents: 4_000, taxId: 'X1234567L', provinceCode: null });
    const file = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(donorsOf(file.content)).toEqual(['12345678Z']);
    expect(file.totalCents).toBe(3_000);
    expect(file.excluded).toEqual({ contributions: 2, amountCents: 7_000 });
  });

  it('un NIF no válido deja fuera cada una de sus aportaciones, no una sola (N130 (2))', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_500, taxId: '12345678A' });
    await donation(org.id, reached.id, { amountCents: 2_500, taxId: '12345678A' });
    const file = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(file.donorCount).toBe(0);
    expect(file.excluded).toEqual({ contributions: 2, amountCents: 4_000 });
  });

  it('un contracargo aún en disputa se cuenta aparte (N131 (2)); uno ganado de un cobro ya devuelto no cuenta (N131 (3))', async () => {
    const org = await organization();
    const reached = await consolidated(org.id);
    await donation(org.id, reached.id, { amountCents: 1_000 });
    const open = await donation(org.id, reached.id, { amountCents: 6_000, status: 'CHARGEBACK', taxId: 'X1234567L' });
    await chargebackCase(open, null);
    const refunded = await donation(org.id, reached.id, { amountCents: 7_000, status: 'CHARGEBACK', taxId: 'Y1234567X', refundCause: 'CAMPAIGN_FAILED' });
    await chargebackCase(refunded, 'WON');
    const file = await exportModel182(db, KEYRING, director(org.id), request(org.id));
    expect(donorsOf(file.content)).toEqual(['12345678Z']);
    expect(file.totalCents).toBe(1_000);
    expect(file.disputed).toEqual({ contributions: 1, amountCents: 6_000 });
  });

  it('una campaña que se consigue en un ejercicio ya cerrado avisa a sus donantes del certificado, una sola vez por persona y ejercicio (N130 (3))', async () => {
    const org = await organization();
    const email = `${uniqueId('certificado')}@pruebas.example`.toLowerCase();
    const first = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt: new Date('2025-12-31T22:30:00Z') });
    const second = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt: new Date('2025-12-31T22:40:00Z') });
    await donation(org.id, first.id, { amountCents: 12_000, fiscalYear: 2025, email, createdAt: new Date('2025-11-15T10:00:00Z') });
    await donation(org.id, second.id, { amountCents: 12_000, fiscalYear: 2025, email, createdAt: new Date('2025-11-16T10:00:00Z') });
    const notices = () => db.outboxMessage.findMany({ where: { templateKey: 'tax.certificateReady', toAddress: email } });

    expect(await closeReachedNow(db, first.id, new Date('2026-01-03T09:00:00Z'), () => keys.hmacSecret)).toBe(true);
    expect(await notices()).toEqual([expect.objectContaining({ payloadJson: { fiscalYear: 2025 } })]);
    expect(await closeReachedNow(db, second.id, new Date('2026-01-03T09:05:00Z'), () => keys.hmacSecret)).toBe(true);
    expect(await notices()).toHaveLength(1);
  });

  it('la tarea de vencimiento da el secreto del aviso: la campaña de un ejercicio ya cerrado que se cierra en ella avisa a sus donantes', async () => {
    const org = await organization();
    const email = `${uniqueId('certificado')}@pruebas.example`.toLowerCase();
    const campaign = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt: new Date('2025-12-31T22:30:00Z') });
    await donation(org.id, campaign.id, { amountCents: 12_000, fiscalYear: 2025, email, createdAt: new Date('2025-11-15T10:00:00Z') });
    const deps: JobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
    await campaignExpiryHandler({ db, now: new Date(), batchSize: 50, deps });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: campaign.id } })).toMatchObject({ status: 'GOAL_REACHED', consolidatedAt: new Date('2025-12-31T22:30:00Z') });
    expect(await db.outboxMessage.findMany({ where: { templateKey: 'tax.certificateReady', toAddress: email } })).toEqual([expect.objectContaining({ payloadJson: { fiscalYear: 2025 } })]);
  });

  it('una campaña que se consigue dentro del ejercicio en curso no avisa: lo hará la tarea del 2 de enero', async () => {
    const org = await organization();
    const email = `${uniqueId('certificado')}@pruebas.example`.toLowerCase();
    const campaign = await createInitiative(db, org.id, { format: 'BUDGET', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 12_000, closesAt: new Date('2026-06-01T10:00:00Z') });
    await donation(org.id, campaign.id, { amountCents: 12_000, email, createdAt: new Date('2026-05-15T10:00:00Z') });
    expect(await closeReachedNow(db, campaign.id, new Date('2026-06-02T09:00:00Z'), () => keys.hmacSecret)).toBe(true);
    expect(await db.outboxMessage.count({ where: { templateKey: 'tax.certificateReady', toAddress: email } })).toBe(0);
  });
});
