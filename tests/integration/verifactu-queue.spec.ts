import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { payoutInvoiceLines, vatIncludedLine } from '@/core/finance/invoice-lines';
import { VERIFACTU_QR_TEST_BASE_URL } from '@/core/tax/verifactu/huella';
import type { KorumPrismaClient } from '@/lib/prisma';
import { issueCompleteInvoice, issueInvoice, issueSimplifiedInvoice, rectifyInvoice, resolveUnknownInvoice } from '@/services/invoicing/invoice.service';
import { AeatSimulator } from '@/services/invoicing/verifactu/aeat-simulator';
import { buildVerifactuSender, type VerifactuSender } from '@/services/invoicing/verifactu/verifactu-config';
import { HttpsVerifactuTransport } from '@/services/invoicing/verifactu/verifactu-https';
import { flushVerifactuQueue } from '@/services/invoicing/verifactu/verifactu-queue';
import { getSetting, invalidateSettingsCache } from '@/services/settings/settings.service';
import { createKeyring } from '@/core/security/crypto';
import { TEST_CERTIFICATE_P12_BASE64, TEST_CERTIFICATE_PASSWORD } from '../support/verifactu-test-certificate';
import { ISSUER_NAME, ISSUER_NIF, restoreSettings, setIssuer, setVerifactuSending, snapshotSettings, stubInvoicingEnv, verifactuClockStart, type SettingsSnapshot } from './invoice-support';
import { createInitiative, createOrganization, createTestClient, table, TEST_KEYRING, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.23 · Envío de las facturas a la AEAT contra el simulador (QA-FIS15; decisiones 246 a 249). Lo que se prueba: cada tipo de factura (F1, F2, R1, R5 y
 * la de una liquidación con la bonificación del Auto-Impulso, N116) se registra con sus campos, su QR del entorno de pruebas y el CSV del envío; la cola respeta
 * el tiempo de espera que dice cada respuesta; una caída se reintenta sola, cada vez más espaciada, y a los 3 fallos avisa; un lote en parte correcto deja cada
 * factura con su estado; un envío rechazado entero avisa al momento sin datos personales; un resultado desconocido se consulta antes de reenviar y nunca se
 * duplica; sin certificado no sale nada y la consola lo dice; con el envío apagado la factura no lleva QR ni se envía; y la base de datos guarda lo resuelto.
 */

const RECIPIENT_NIF = 'B12345674';
let db: KorumPrismaClient;
let snapshot: SettingsSnapshot;
let organizationId: string;
let initiativeId: number;
let simulator: AeatSimulator;
let sender: VerifactuSender;
/** Reloj de la cola, siempre por delante de los envíos que dejaron las pruebas anteriores (se fija al empezar). */
let clock = Date.now();
const now = () => new Date(clock);
const tick = (seconds: number) => {
  clock += seconds * 1000;
};
const flush = (overrides: { sender?: VerifactuSender } = {}) => flushVerifactuQueue(db, overrides.sender ?? sender, { now });

const issueF1 = (baseAmountCents = 3_750) =>
  issueInvoice(db, { idempotencyKey: uniqueId('vf-f1'), organizationId, issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, recipientName: 'Comercio del Barrio SL', recipientTaxId: RECIPIENT_NIF, keyring: TEST_KEYRING, concept: 'Gestión de un comercio', baseAmountCents, taxRateBps: 2100 });

async function issueF2() {
  const contribution = await db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: 2026, type: 'TICKET', amountCents: 500, guaranteeContributionCents: 0, totalChargedCents: 555, paymentMethod: 'CARD', paycometOrder: uniqueId('VF'), status: 'COMPLETED' }
  });
  return issueSimplifiedInvoice(db, { idempotencyKey: uniqueId('vf-f2'), organizationId, contributionId: contribution.id, issuer: { taxId: ISSUER_NIF, name: ISSUER_NAME }, concept: 'Gastos de gestión digital', lines: [vatIncludedLine('DIGITAL_FEE', 55)] });
}

const statusOf = async (id: number) => db.invoice.findUniqueOrThrow({ where: { id }, select: { verifactuStatus: true, verifactuEnvironment: true, verifactuQrUrl: true, providerReference: true, verifactuErrorCode: true, verifactuErrorText: true, verifactuSubmissionId: true } });
const registerXml = () => simulator.received.filter((entry) => entry.operation === 'REGISTER').map((entry) => entry.xml);
/** Retoca una factura con acceso directo a la base, saltándose su candado: lo que haría alguien que la manipula fuera de KORUM. */
async function tamperTotal(invoiceId: number, deltaCents: number): Promise<void> {
  await db.$transaction([
    db.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
    db.$executeRawUnsafe(`UPDATE ${table('Invoice')} SET "baseAmountCents" = "baseAmountCents" + $1, "totalAmountCents" = "totalAmountCents" + $1 WHERE "id" = $2`, deltaCents, invoiceId),
    db.$executeRawUnsafe(`UPDATE ${table('InvoiceLine')} SET "baseAmountCents" = "baseAmountCents" + $1, "totalAmountCents" = "totalAmountCents" + $1 WHERE "invoiceId" = $2`, deltaCents, invoiceId)
  ]);
}
const alertsOf = (type: string) => db.opsAlert.findMany({ where: { type: type as never, status: 'OPEN' }, orderBy: { lastSeenAt: 'desc' } });

/** Deja la cola vacía (lo que una prueba deja pendiente lo envía un simulador nuevo) para que la siguiente empiece limpia. */
async function drain() {
  for (let round = 0; round < 6; round += 1) {
    tick(7_200);
    const left = await db.invoice.count({ where: { verifactuEnvironment: 'TEST', verifactuStatus: { in: ['PENDING', 'SENT'] } } });
    if (left === 0) return;
    await flushVerifactuQueue(db, { ...sender, transport: new AeatSimulator({ waitSeconds: 0 }) }, { now });
  }
}

beforeAll(async () => {
  db = createTestClient();
  stubInvoicingEnv();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  snapshot = await snapshotSettings(db);
  clock = await verifactuClockStart(db);
  await setIssuer(db, true);
  const organization = await createOrganization(db);
  organizationId = organization.id;
  initiativeId = (await createInitiative(db, organizationId, { status: 'FUNDRAISING' })).id;
  // Lo que otras suites dejaron esperando sale antes con un simulador aparte, para que cada prueba cuente solo lo suyo.
  sender = { environment: 'TEST', transport: new AeatSimulator({ waitSeconds: 0 }), missing: [], keyring: TEST_KEYRING };
  await drain();
  // La cadena es una sola: la primera factura de estas pruebas se encadena a una emitida con el envío apagado y un emisor válido.
  await setVerifactuSending(db, false);
  await issueF1();
  await setVerifactuSending(db, true);
});

beforeEach(() => {
  simulator = new AeatSimulator({ waitSeconds: 0 });
  sender = { environment: 'TEST', transport: simulator, missing: [], keyring: TEST_KEYRING };
});

afterEach(async () => {
  await setVerifactuSending(db, true);
  await drain();
  await db.opsAlert.deleteMany({ where: { type: { in: ['VERIFACTU_SUBMISSION_FAILING', 'VERIFACTU_RECORD_REJECTED', 'VERIFACTU_RECORD_WITH_ERRORS'] } } });
});

afterAll(async () => {
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

describe('QA-FIS15 · registro de cada tipo de factura', () => {
  it('F1, F2, R1 y R5 salen en un solo envío con sus campos (destinatario, rectificativa por diferencias y facturas rectificadas), su QR de pruebas y el CSV', async () => {
    const f1 = await issueF1();
    const f2 = await issueF2();
    const r1 = await rectifyInvoice(db, { invoiceId: f1.id, issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, keyring: TEST_KEYRING, concept: 'Anulación de la gestión' });
    const r5 = await rectifyInvoice(db, { invoiceId: f2.id, issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, keyring: TEST_KEYRING, concept: 'Devolución de la compra' });
    expect([f1.invoiceType, f2.invoiceType, r1.invoiceType, r5.invoiceType]).toEqual(['F1', 'F2', 'R1', 'R5']);
    for (const invoice of [f1, f2, r1, r5]) {
      expect(invoice).toMatchObject({ verifactuStatus: 'PENDING', verifactuEnvironment: 'TEST' });
      expect(invoice.verifactuQrUrl).toContain(`${VERIFACTU_QR_TEST_BASE_URL}?nif=${ISSUER_NIF}&numserie=${encodeURIComponent(invoice.invoiceNumber)}`);
    }

    const report = await flush();
    expect(report).toMatchObject({ batches: 1, registered: 4, rejected: 0, blocked: null });
    const [xml] = registerXml();
    expect(registerXml()).toHaveLength(1);
    // La cabecera lleva al obligado; cada registro, su tipo y su encadenamiento.
    expect(xml).toContain(`<sum1:NombreRazon>${ISSUER_NAME}</sum1:NombreRazon><sum1:NIF>${ISSUER_NIF}</sum1:NIF>`);
    expect(xml?.match(/<sum1:TipoRectificativa>I<\/sum1:TipoRectificativa>/g)).toHaveLength(2);
    expect(xml?.match(/<sum1:FacturasRectificadas>/g)).toHaveLength(2);
    // Destinatario solo en las completas (F1 y R1), con su NIF descifrado.
    expect(xml?.match(/<sum1:Destinatarios>/g)).toHaveLength(2);
    expect(xml).toContain(`<sum1:NIF>${RECIPIENT_NIF}</sum1:NIF>`);
    expect(xml?.match(/<sum1:RegistroAnterior>/g)).toHaveLength(4);

    const submission = await db.verifactuSubmission.findFirstOrThrow({ where: { invoices: { some: { id: f1.id } } } });
    expect(submission).toMatchObject({ environment: 'TEST', recordCount: 4, outcome: 'CORRECT', waitSeconds: 0 });
    expect(submission.csv).toMatch(/^SIM[0-9A-F]{14}$/);
    for (const invoice of [f1, f2, r1, r5]) {
      expect(await statusOf(invoice.id)).toMatchObject({ verifactuStatus: 'ACCEPTED', providerReference: submission.csv, verifactuErrorCode: null, verifactuSubmissionId: submission.id });
      // Lo registrado cuadra al céntimo con la factura (y la factura, con su asiento: Sprint 5.20b).
      const record = simulator.records.get(`${ISSUER_NIF}|${invoice.invoiceNumber}`);
      expect(record).toMatchObject({ state: 'Correcto', hash: invoice.verifactuHash, taxTotal: (invoice.taxAmountCents / 100).toFixed(2), amountTotal: (invoice.totalAmountCents / 100).toFixed(2) });
    }
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'verifactu.submission', targetId: String(submission.id) } });
    expect(audit.metadataJson).toMatchObject({ environment: 'TEST', outcome: 'CORRECT', records: 4, registered: 4, rejected: 0, csv: submission.csv });
  });

  it('N116: la factura de una liquidación con la bonificación del Auto-Impulso se registra con el IVA solo sobre lo que KORUM cobra', async () => {
    const lines = payoutInvoiceLines({ bracketFeeCents: 35_000, selfBoostCents: 30_000, maintFeeCents: 0, gatewayInGoalCents: 0 });
    const invoice = await issueCompleteInvoice(db, { idempotencyKey: uniqueId('vf-boost'), organizationId, issuer: { taxId: ISSUER_NIF, name: ISSUER_NAME }, recipient: { name: 'AMPA de Pruebas', taxId: 'G12345674', address: 'Calle Mayor 1, Barcelona' }, keyring: TEST_KEYRING, concept: 'Liquidación de la campaña', lines });
    expect(invoice).toMatchObject({ baseAmountCents: 4_132, taxAmountCents: 868, totalAmountCents: 5_000 });
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
    // Un solo desglose al 21 %: la comisión entera menos la bonificación, base con base y cuota con cuota.
    expect(registerXml()[0]).toContain('<sum1:DetalleDesglose><sum1:ClaveRegimen>01</sum1:ClaveRegimen><sum1:CalificacionOperacion>S1</sum1:CalificacionOperacion><sum1:TipoImpositivo>21</sum1:TipoImpositivo><sum1:BaseImponibleOimporteNoSujeto>41.32</sum1:BaseImponibleOimporteNoSujeto><sum1:CuotaRepercutida>8.68</sum1:CuotaRepercutida></sum1:DetalleDesglose>');
    expect(simulator.records.get(`${ISSUER_NIF}|${invoice.invoiceNumber}`)).toMatchObject({ state: 'Correcto', taxTotal: '8.68', amountTotal: '50.00' });
  });
});

describe('QA-FIS15 · control de flujo y caídas', () => {
  it('respeta el tiempo de espera de cada respuesta, que cambia (TiempoEsperaEnvio)', async () => {
    simulator.configure({ waitSeconds: [5, 120] });
    await issueF1();
    expect((await flush()).batches).toBe(1);
    const second = await issueF1();
    tick(1);
    const early = await flush();
    expect(early).toMatchObject({ batches: 0, blocked: null });
    expect(early.nextAttemptAt?.getTime()).toBe(clock + 4_000);
    tick(5);
    expect((await flush()).batches).toBe(1);
    expect((await statusOf(second.id)).verifactuStatus).toBe('ACCEPTED');
    // La AEAT pide ahora 2 minutos: al minuto todavía no sale.
    const third = await issueF1();
    tick(60);
    expect((await flush()).batches).toBe(0);
    expect((await statusOf(third.id)).verifactuStatus).toBe('PENDING');
    tick(61);
    expect((await flush()).batches).toBe(1);
    expect((await statusOf(third.id)).verifactuStatus).toBe('ACCEPTED');
    expect(registerXml()).toHaveLength(3);
  });

  it('una caída temporal se reintenta sola, cada vez más espaciada; a los 3 fallos seguidos avisa y el primer envío atendido cierra el aviso', async () => {
    const invoice = await issueF1();
    const before = (await db.verifactuSubmission.aggregate({ _max: { id: true } }))._max.id ?? 0;
    simulator.failNext({ kind: 'SERVER_FAULT' }, { kind: 'NETWORK' }, { kind: 'SERVER_FAULT' });
    expect(await flush()).toMatchObject({ batches: 1, registered: 0 });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('PENDING');
    expect(await alertsOf('VERIFACTU_SUBMISSION_FAILING')).toHaveLength(0);
    // Primer reintento al minuto; el segundo, a los dos.
    tick(30);
    expect((await flush()).batches).toBe(0);
    tick(31);
    expect((await flush()).batches).toBe(1);
    tick(61);
    expect((await flush()).batches).toBe(0);
    tick(60);
    expect((await flush()).batches).toBe(1);
    const [alert] = await alertsOf('VERIFACTU_SUBMISSION_FAILING');
    expect(alert).toMatchObject({ severity: 'CRITICAL', dedupeKey: 'VERIFACTU_SUBMISSION_FAILING:TEST' });
    expect(alert?.detailJson).toMatchObject({ environment: 'TEST', reason: 'OUTAGE', failures: 3, pending: 1 });
    const outcomes = await db.verifactuSubmission.findMany({ where: { id: { gt: before } }, orderBy: { id: 'asc' }, select: { outcome: true } });
    expect(outcomes.map((row) => row.outcome)).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE']);
    tick(241);
    expect((await flush()).registered).toBe(1);
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
    expect(await alertsOf('VERIFACTU_SUBMISSION_FAILING')).toHaveLength(0);
    expect(registerXml()).toHaveLength(4);
  });

  it('un lote en parte correcto deja cada factura con su estado: rechazada (alerta crítica), aceptada con errores (aviso) y aceptadas', async () => {
    const [first, rejected, withErrors] = [await issueF1(), await issueF1(), await issueInvoice(db, { idempotencyKey: uniqueId('vf-f1'), organizationId, issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, recipientName: 'Otro Comercio SL', recipientTaxId: 'A58818501', keyring: TEST_KEYRING, concept: 'Gestión de un comercio', baseAmountCents: 1_000, taxRateBps: 2100 })];
    simulator.rejectRecord(rejected.invoiceNumber);
    simulator.configure({ unknownRecipients: ['A58818501'], waitSeconds: 0 });
    expect(await flush()).toMatchObject({ batches: 1, registered: 2, rejected: 1 });
    const submission = await db.verifactuSubmission.findFirstOrThrow({ where: { invoices: { some: { id: first.id } } } });
    expect(submission.outcome).toBe('PARTIALLY_CORRECT');
    expect(await statusOf(first.id)).toMatchObject({ verifactuStatus: 'ACCEPTED' });
    expect(await statusOf(rejected.id)).toMatchObject({ verifactuStatus: 'REJECTED', verifactuErrorCode: '1100' });
    expect(await statusOf(withErrors.id)).toMatchObject({ verifactuStatus: 'ACCEPTED_WITH_ERRORS', verifactuErrorCode: '2001' });
    const [rejectedAlert] = await alertsOf('VERIFACTU_RECORD_REJECTED');
    expect(rejectedAlert).toMatchObject({ severity: 'CRITICAL', targetType: 'Invoice', targetId: String(rejected.id), organizationId });
    expect(rejectedAlert?.detailJson).toMatchObject({ invoiceNumber: rejected.invoiceNumber, errorCode: '1100' });
    const [warning] = await alertsOf('VERIFACTU_RECORD_WITH_ERRORS');
    expect(warning).toMatchObject({ severity: 'WARNING', targetId: String(withErrors.id) });
    expect(await db.auditLog.count({ where: { action: 'invoice.rejected', targetId: String(rejected.id) } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'invoice.registration_issue', targetId: String(withErrors.id) } })).toBe(1);
    // Lo resuelto no se reenvía: la cola queda vacía.
    tick(60);
    expect((await flush()).batches).toBe(0);
    expect(registerXml()).toHaveLength(1);
  });

  it('un envío rechazado entero (NIF del titular no identificado, 4104) avisa al momento, sin el NIF ni la razón social, y no registra nada', async () => {
    simulator.configure({ unknownIssuers: [ISSUER_NIF], waitSeconds: 0 });
    const invoice = await issueF1();
    expect(await flush()).toMatchObject({ batches: 1, registered: 0, rejected: 0 });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('PENDING');
    const [alert] = await alertsOf('VERIFACTU_SUBMISSION_FAILING');
    expect(alert?.detailJson).toMatchObject({ reason: 'ENVELOPE', errorCode: '4104', failures: 1 });
    const detail = JSON.stringify(alert?.detailJson);
    expect(detail).not.toContain(ISSUER_NIF);
    expect(detail).not.toContain(ISSUER_NAME);
    expect(detail).toContain('[NIF]');
    const submission = await db.verifactuSubmission.findFirstOrThrow({ orderBy: { id: 'desc' } });
    expect(submission).toMatchObject({ outcome: 'REJECTED_ENVELOPE', errorCode: '4104', csv: null });
    // Arreglado (la AEAT ya identifica al titular), el siguiente intento lo registra y cierra el aviso.
    simulator.configure({ unknownIssuers: [] });
    tick(61);
    expect((await flush()).registered).toBe(1);
    expect(await alertsOf('VERIFACTU_SUBMISSION_FAILING')).toHaveLength(0);
  });

  it('una respuesta perdida después de registrar se consulta antes de reenviar: queda aceptada y no se duplica', async () => {
    const invoice = await issueF1();
    simulator.failNext({ kind: 'LOST_AFTER_REGISTER' });
    expect(await flush()).toMatchObject({ batches: 1, registered: 0 });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('SENT');
    expect((await db.verifactuSubmission.findFirstOrThrow({ orderBy: { id: 'desc' } })).outcome).toBe('UNKNOWN');
    tick(61);
    const report = await flush();
    expect(report.consulted).toBe(1);
    expect(await statusOf(invoice.id)).toMatchObject({ verifactuStatus: 'ACCEPTED' });
    expect(simulator.received.map((entry) => entry.operation)).toEqual(['REGISTER', 'QUERY']);
    expect(await db.auditLog.count({ where: { action: 'invoice.accepted', targetId: String(invoice.id) } })).toBe(1);
  });

  it('un registro que la AEAT ya tenía (3000) no se da por bueno sin más: queda pendiente de la consulta, que lo acepta con la misma huella y con otra lo deja para una persona', async () => {
    const same = await issueF1();
    const other = await issueF1(1_400);
    // La respuesta se pierde tras registrar las dos, y alguien las vuelve a poner en la cola sin consultar (una base restaurada, una resolución a mano errónea).
    simulator.failNext({ kind: 'LOST_AFTER_REGISTER' });
    await flush();
    await db.invoice.updateMany({ where: { id: { in: [same.id, other.id] } }, data: { verifactuStatus: 'PENDING', sentAt: null } });
    // La AEAT tiene la segunda con otra huella: lo registrado con ese número no es lo que KORUM emitió.
    const key = `${ISSUER_NIF}|${other.invoiceNumber}`;
    simulator.records.set(key, { ...simulator.records.get(key)!, hash: 'F'.repeat(64) });
    tick(3_601);
    expect(await flush()).toMatchObject({ batches: 1, registered: 0, rejected: 0 });
    expect((await statusOf(same.id)).verifactuStatus).toBe('SENT');
    expect((await statusOf(other.id)).verifactuStatus).toBe('SENT');
    tick(61);
    expect((await flush()).consulted).toBe(2);
    expect((await statusOf(same.id)).verifactuStatus).toBe('ACCEPTED');
    expect((await statusOf(other.id)).verifactuStatus).toBe('SENT');
    expect(await alertsOf('VERIFACTU_RECORD_REJECTED')).toHaveLength(0);
    // La de otra huella la resuelve una persona; para que la siguiente prueba empiece limpia, se cierra aquí como registrada.
    const { actor } = await verifiedSuperadmin(db);
    await resolveUnknownInvoice(db, actor, other.id, { registered: true, status: 'ACCEPTED', providerReference: null });
  });

  it('una respuesta ilegible sin registro: la consulta no la encuentra, vuelve a la cola y se registra una sola vez', async () => {
    const invoice = await issueF1();
    simulator.failNext({ kind: 'UNREADABLE' });
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('SENT');
    // Pasado el tiempo de reintento (los envíos sin respuesta seguidos lo van espaciando, también los de la prueba anterior).
    tick(3_601);
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
    expect(simulator.received.map((entry) => entry.operation)).toEqual(['REGISTER', 'QUERY', 'REGISTER']);
    expect(await db.auditLog.count({ where: { action: 'invoice.registration_retry', targetId: String(invoice.id) } })).toBe(1);
  });

  it('una respuesta HTTP sin SOAP no llegó al servicio: con un 4xx vuelve a la cola y avisa al momento con su código; con un 5xx se reintenta', async () => {
    const invoice = await issueF1();
    simulator.failNext({ kind: 'HTTP_ERROR', status: 403 });
    expect(await flush()).toMatchObject({ batches: 1, registered: 0 });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('PENDING');
    expect((await db.verifactuSubmission.findFirstOrThrow({ orderBy: { id: 'desc' } })).outcome).toBe('REJECTED_ENVELOPE');
    const [alert] = await alertsOf('VERIFACTU_SUBMISSION_FAILING');
    expect(alert?.detailJson).toMatchObject({ reason: 'ENVELOPE', errorCode: 'HTTP_403' });
    tick(3_601);
    simulator.failNext({ kind: 'HTTP_ERROR', status: 503 });
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('PENDING');
    expect((await db.verifactuSubmission.findFirstOrThrow({ orderBy: { id: 'desc' } })).outcome).toBe('UNAVAILABLE');
    tick(3_601);
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
    expect(simulator.received.map((entry) => entry.operation)).toEqual(['REGISTER', 'REGISTER', 'REGISTER']);
  });

  it('una factura que la AEAT tiene con otra huella se queda para una persona, con su turno de consulta movido al final', async () => {
    const invoice = await issueF1();
    simulator.failNext({ kind: 'LOST_AFTER_REGISTER' });
    await flush();
    const stored = simulator.records.get(`${ISSUER_NIF}|${invoice.invoiceNumber}`)!;
    simulator.records.set(`${ISSUER_NIF}|${invoice.invoiceNumber}`, { ...stored, hash: 'F'.repeat(64) });
    tick(61);
    expect((await flush()).consulted).toBe(1);
    const after = await db.invoice.findUniqueOrThrow({ where: { id: invoice.id }, select: { verifactuStatus: true, verifactuCheckedAt: true } });
    expect(after.verifactuStatus).toBe('SENT');
    expect(after.verifactuCheckedAt?.getTime()).toBe(clock);
    // Lo resuelve una persona; aquí, para que la siguiente prueba empiece limpia, la AEAT vuelve a tener la suya.
    simulator.records.set(`${ISSUER_NIF}|${invoice.invoiceNumber}`, stored);
    tick(61);
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
  });

  it('dos envíos a la vez no mandan lo mismo: uno espera', async () => {
    await issueF1();
    const reports = await Promise.all([flush(), flush()]);
    expect(reports.map((report) => report.batches).sort()).toEqual([0, 1]);
    expect(registerXml()).toHaveLength(1);
  });
});

describe('QA-FIS15 · configuración (decisiones 246 y 248)', () => {
  it('con el envío apagado la factura nueva no lleva QR ni se envía; las que ya esperaban sí salen', async () => {
    const waiting = await issueF1();
    await setVerifactuSending(db, false);
    const off = await issueF1();
    expect(off).toMatchObject({ verifactuStatus: 'NOT_SUBMITTED', verifactuEnvironment: null, verifactuQrUrl: null });
    expect(await flush()).toMatchObject({ registered: 1 });
    expect((await statusOf(waiting.id)).verifactuStatus).toBe('ACCEPTED');
    expect((await statusOf(off.id)).verifactuStatus).toBe('NOT_SUBMITTED');
    expect(registerXml()[0]).not.toContain(off.invoiceNumber);
  });

  it('sin certificado no se envía nada y la consola dice qué falta; uno que no se abre con su contraseña cuenta como que falta', async () => {
    await db.platformSecret.deleteMany({ where: { key: { in: ['invoicing.aeatCertificate', 'invoicing.aeatCertificatePassword'] } } });
    vi.stubEnv('VERIFACTU_CERT_P12_BASE64', '');
    vi.stubEnv('VERIFACTU_CERT_PASSWORD', '');
    invalidateSettingsCache();
    const none = await buildVerifactuSender(db, { mode: 'sandbox', keyring: TEST_KEYRING });
    expect(none).toMatchObject({ environment: 'TEST', missing: ['invoicing.aeatCertificate', 'invoicing.aeatCertificatePassword'] });
    const invoice = await issueF1();
    expect(await flush({ sender: none })).toMatchObject({ batches: 0, blocked: 'CONFIGURATION' });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('PENDING');
    const [alert] = await alertsOf('VERIFACTU_SUBMISSION_FAILING');
    expect(alert?.detailJson).toMatchObject({ reason: 'CONFIGURATION', missing: ['invoicing.aeatCertificate', 'invoicing.aeatCertificatePassword'] });

    // El NIF y el certificado solo llegan por configuración externa: aquí, las variables de respaldo del servidor.
    vi.stubEnv('VERIFACTU_CERT_P12_BASE64', TEST_CERTIFICATE_P12_BASE64);
    vi.stubEnv('VERIFACTU_CERT_PASSWORD', 'otra-contraseña');
    invalidateSettingsCache();
    expect((await buildVerifactuSender(db, { mode: 'sandbox', keyring: TEST_KEYRING })).missing).toEqual(['invoicing.aeatCertificate', 'invoicing.aeatCertificatePassword']);
    vi.stubEnv('VERIFACTU_CERT_PASSWORD', TEST_CERTIFICATE_PASSWORD);
    invalidateSettingsCache();
    const ready = await buildVerifactuSender(db, { mode: 'live', keyring: TEST_KEYRING });
    expect(ready).toMatchObject({ environment: 'PRODUCTION', missing: [] });
    expect(ready.transport).toBeInstanceOf(HttpsVerifactuTransport);
    // Solo sin cobros reales (`mock`) se usa el simulador de la AEAT, siempre en el entorno de pruebas, y no hace falta nada; con cobros reales, nunca.
    const simulated = await buildVerifactuSender(db, { mode: 'mock', keyring: TEST_KEYRING });
    expect(simulated).toMatchObject({ environment: 'TEST', missing: [] });
    expect(simulated.transport).toBeInstanceOf(AeatSimulator);
    expect(ready.transport).not.toBeInstanceOf(AeatSimulator);
    vi.stubEnv('VERIFACTU_CERT_P12_BASE64', '');
    vi.stubEnv('VERIFACTU_CERT_PASSWORD', '');
    invalidateSettingsCache();
  });

  it('al emitir, el interruptor se lee de la base y no de la caché de los ajustes: con varios servidores, uno que aún tiene «apagado» en su caché no deja una factura sin enviar', async () => {
    await setVerifactuSending(db, false);
    expect(await getSetting(db, 'invoicing.verifactuSending')).toBe('OFF');
    // Lo enciende otro servidor: este no se entera por su caché.
    await db.platformSetting.update({ where: { key: 'invoicing.verifactuSending' }, data: { valueJson: 'ON' } });
    expect(await getSetting(db, 'invoicing.verifactuSending')).toBe('OFF');
    const invoice = await issueF1();
    expect(invoice).toMatchObject({ verifactuStatus: 'PENDING', verifactuEnvironment: 'TEST' });
    invalidateSettingsCache();
    expect(await flush()).toMatchObject({ registered: 1 });
  });

  it('el NIF del emisor se guarda normalizado en la factura, venga como venga: la huella, el QR y el registro lo llevan como lo tiene la AEAT', async () => {
    const invoice = await issueInvoice(db, { idempotencyKey: uniqueId('vf-f1'), organizationId, issuerTaxId: 'b-1234 5674', issuerName: ISSUER_NAME, recipientName: 'Comercio del Barrio SL', recipientTaxId: RECIPIENT_NIF, keyring: TEST_KEYRING, concept: 'Gestión de un comercio', baseAmountCents: 1_200, taxRateBps: 2100 });
    expect(invoice.issuerTaxId).toBe(ISSUER_NIF);
    expect(invoice.verifactuQrUrl).toContain(`nif=${ISSUER_NIF}&`);
    expect(await flush()).toMatchObject({ registered: 1, rejected: 0 });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
  });

  it('sin la clave con que se cifró el NIF de un destinatario no sale nada: es la configuración y no la factura, que espera sin rechazarse', async () => {
    const invoice = await issueF1();
    const withoutKey = createKeyring({ version: 2, key: Buffer.alloc(32, 7).toString('base64') });
    expect(await flush({ sender: { ...sender, keyring: withoutKey } })).toMatchObject({ batches: 0, blocked: 'CONFIGURATION' });
    expect(await statusOf(invoice.id)).toMatchObject({ verifactuStatus: 'PENDING', verifactuErrorCode: null });
    expect(registerXml()).toHaveLength(0);
    const [alert] = await alertsOf('VERIFACTU_SUBMISSION_FAILING');
    expect(alert?.detailJson).toMatchObject({ reason: 'CONFIGURATION', missing: ['ENCRYPTION_PREVIOUS_KEYS'] });
    expect(await alertsOf('VERIFACTU_RECORD_REJECTED')).toHaveLength(0);
    // Con la clave de vuelta, sale.
    expect(await flush()).toMatchObject({ registered: 1 });
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
  });

  it('con la clave presente, un NIF del destinatario que no se descifra es un dato dañado de esa factura: se aparta sola y las demás salen', async () => {
    const good = await issueF1();
    const damaged = await issueF1(1_300);
    // Se estropea el NIF cifrado saltándose el candado de las facturas emitidas (no entra en la huella, así que solo falla al descifrarlo).
    await db.$transaction([
      db.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
      db.$executeRawUnsafe(`UPDATE ${table('Invoice')} SET "recipientTaxIdEnc" = reverse("recipientTaxIdEnc") WHERE "id" = $1`, damaged.id)
    ]);
    expect(await flush()).toMatchObject({ batches: 1, registered: 1, rejected: 1 });
    expect(await statusOf(damaged.id)).toMatchObject({ verifactuStatus: 'REJECTED', verifactuErrorCode: 'KORUM', verifactuErrorText: 'RECIPIENT' });
    expect((await statusOf(good.id)).verifactuStatus).toBe('ACCEPTED');
    expect(await alertsOf('VERIFACTU_SUBMISSION_FAILING')).toHaveLength(0);
  });

  it('una factura cuyo registro no puede salir (sin razón social del emisor) se aparta como rechazada por KORUM sin tumbar el envío de las demás', async () => {
    const good = await issueF1();
    const broken = await issueInvoice(db, { idempotencyKey: uniqueId('vf-f1'), organizationId, issuerTaxId: ISSUER_NIF, recipientName: 'Comercio del Barrio SL', recipientTaxId: RECIPIENT_NIF, keyring: TEST_KEYRING, concept: 'Gestión de un comercio', baseAmountCents: 900, taxRateBps: 2100 });
    expect(await flush()).toMatchObject({ batches: 1, registered: 1, rejected: 1 });
    expect(await statusOf(broken.id)).toMatchObject({ verifactuStatus: 'REJECTED', verifactuErrorCode: 'KORUM' });
    // El motivo se guarda como código (la consola lo traduce): sin la razón social del emisor.
    expect((await statusOf(broken.id)).verifactuErrorText).toBe('ISSUER_NAME');
    expect((await statusOf(good.id)).verifactuStatus).toBe('ACCEPTED');
    expect(registerXml()[0]).not.toContain(broken.invoiceNumber);
    expect((await alertsOf('VERIFACTU_RECORD_REJECTED')).map((alert) => alert.targetId)).toContain(String(broken.id));
  });
});

describe('QA-FIS15 · lo que se envía es lo que se emitió', () => {
  it('una factura retocada fuera de KORUM (su huella ya no sale de sus datos) no se envía: se aparta con alerta crítica', async () => {
    const invoice = await issueF1();
    await tamperTotal(invoice.id, 100);
    try {
      expect(await flush()).toMatchObject({ registered: 0, rejected: 1 });
      expect(await statusOf(invoice.id)).toMatchObject({ verifactuStatus: 'REJECTED', verifactuErrorCode: 'KORUM' });
      expect((await statusOf(invoice.id)).verifactuErrorText).toBe('HASH_MISMATCH');
      expect(registerXml()).toHaveLength(0);
      expect((await alertsOf('VERIFACTU_RECORD_REJECTED')).map((alert) => alert.targetId)).toContain(String(invoice.id));
    } finally {
      await tamperTotal(invoice.id, -100);
    }
  });
});

describe('QA-FIS15 · la base de datos guarda lo resuelto', () => {
  it('el entorno no cambia, un registro resuelto no vuelve atrás y sin envío no hay entorno ni QR', async () => {
    const invoice = await issueF1();
    await expect(db.invoice.update({ where: { id: invoice.id }, data: { verifactuEnvironment: 'PRODUCTION' } })).rejects.toThrow(/Invoice_immutable_guard/);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Invoice')} SET "verifactuStatus" = 'NOT_SUBMITTED' WHERE "id" = $1`, invoice.id)).rejects.toThrow(/Invoice_verifactu_environment_check/);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Invoice')} SET "verifactuQrUrl" = NULL WHERE "id" = $1`, invoice.id)).rejects.toThrow(/Invoice_verifactu_qr_check|Invoice_immutable_guard/);
    await flush();
    expect((await statusOf(invoice.id)).verifactuStatus).toBe('ACCEPTED');
    await expect(db.invoice.update({ where: { id: invoice.id }, data: { verifactuStatus: 'PENDING' } })).rejects.toThrow(/Invoice_immutable_guard/);
    await expect(db.verifactuSubmission.create({ data: { environment: 'TEST', recordCount: 0, sentAt: now() } })).rejects.toThrow();
    await expect(db.verifactuSubmission.create({ data: { environment: 'TEST', recordCount: 1, sentAt: now(), outcome: 'CORRECT' } })).rejects.toThrow();
  });
});
