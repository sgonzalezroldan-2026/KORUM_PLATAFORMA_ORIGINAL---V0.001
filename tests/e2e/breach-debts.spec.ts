import { randomInt, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { validateTaxId } from '@/core/tax/tax-id';
import { mockNotificationSecrets } from '@/services/payments/provider-factory';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { emailTo, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * Sprint 5.20c3 · Liquidaciones al 0 % en la consola y deuda por incumplimiento (QA-PAY28, decisiones 196, 211 y 213), como personas reales con cobros
 * simulados:
 * - Una entidad liquida una campaña al 0 % y el dinero no va a su destino: Revisiones la enseña con lo declarado y la confirmación de quien la pidió; el
 *   Super-Admin pone desde la ficha 360º la comisión que correspondía, sin pasar de su tope (que baja con lo ya puesto); la entidad la ve con su factura y
 *   recibe el aviso con la explicación.
 * - Otra entidad incumple de otra forma: una penalización sin IVA ni factura, con su justificante en PDF, que descargan quienes firman en ella y el Super-Admin.
 * Escritorio y 430 px, axe, sin textos sin traducir ni errores de consola.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const PAYEE = 'Banco de Alimentos del barrio';
const MISUSE = 'La entidad confirmó el destino, pero el dinero pagó la pintura del gimnasio y no llegó al Banco de Alimentos declarado.';
const PENALTY = 'Se publicó un evento con la portería sin PIN y KORUM atendió las reclamaciones de las familias por las entradas duplicadas.';

test.describe.configure({ timeout: 360_000 });

const provider = new MockPaycometProvider({ secrets: mockNotificationSecrets(String(E2E_SERVER_ENV.DATA_HMAC_SECRET)) });

async function notifyPayment(request: APIRequestContext, order: string, amountCents: number) {
  const { rawBody, contentType } = provider.buildNotification({ kind: 'PAYMENT', order, amountCents });
  const response = await request.post('/api/webhooks/paycomet', { data: rawBody, headers: { 'content-type': contentType } });
  expect(response.status()).toBe(200);
}

/** Envía los emails pendientes como lo haría el cron, en una ejecución propia: la del hueco actual puede haberla gastado otra prueba. */
async function runOutbox(request: APIRequestContext) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'OUTBOX_DISPATCH'::"JobType", '{}', now(), now())`, [`OUTBOX_DISPATCH:e2e-${randomUUID()}`]));
  const response = await request.get('/api/cron/outbox-dispatch', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

/**
 * Una campaña de presupuesto copiada de la semilla (Cervantes) a la entidad de la prueba, con 1.000 € recaudados de verdad (un cobro simulado) y ya liquidada:
 * su liquidación, enviada a la cuenta de la entidad con el destino confirmado por quien la pidió. `exempt`: una campaña al 0 % con su destino declarado.
 */
async function settledCampaign(request: APIRequestContext, entity: RegisteredEntity, title: string, exempt: boolean): Promise<{ initiativeId: number; payoutId: number; organizationId: string }> {
  const { initiativeId, organizationId, directorId } = await withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set([
      'id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions',
      'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt',
      'exemptPurposeType', 'exemptPayeeName', 'exemptActivityOn', 'exemptEvidenceFileId', 'exemptReviewDeadlineAt', 'exemptApprovedAt'
    ]);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt", "exemptPurposeType", "exemptPayeeName", "exemptApprovedAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 100000, now() + interval '30 days',
              CASE WHEN $4 THEN 'NGO_DONATION'::"ExemptPurposeType" END, CASE WHEN $4 THEN $5 END, CASE WHEN $4 THEN now() END
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id, "organizationId"`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, entity.slug, title, exempt, PAYEE]
    );
    const director = await db.query(`SELECT id FROM "User" WHERE lower("email") = lower($1)`, [entity.director]);
    return { initiativeId: Number(rows[0].id), organizationId: String(rows[0].organizationId), directorId: String(director.rows[0].id) };
  });
  const order = `KD${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "Contribution" ("organizationId", "initiativeId", "fiscalYear", "type", "amountCents", "guaranteeContributionCents", "totalChargedCents", "paymentMethod", "paycometOrder", "status", "guestEmail")
       VALUES ($1, $2, EXTRACT(YEAR FROM now())::int, 'DONATION', 100000, 0, 100000, 'BIZUM', $3, 'PENDING', $4)`,
      [organizationId, initiativeId, order, `familia-${randomUUID().slice(0, 8)}@familias.example`]
    )
  );
  await notifyPayment(request, order, 100_000);
  await expect.poll(async () => Number((await withE2eDb((db) => db.query(`SELECT "raisedCents" FROM "Initiative" WHERE id = $1`, [initiativeId]))).rows[0].raisedCents), { timeout: 15_000 }).toBe(100_000);
  const payoutId = await withE2eDb(async (db) => {
    await db.query(`UPDATE "Initiative" SET status = 'CLOSED' WHERE id = $1`, [initiativeId]);
    const { rows } = await db.query(
      `INSERT INTO "EscrowPayout" ("organizationId", "initiativeId", "destinationType", "beneficiaryName", "netPaidCents", "korumFeeSettledCents", "status", "requestedById", "purposeConfirmedAt", "approvedAt", "updatedAt")
       VALUES ($1, $2, 'ORGANIZATION', 'AMPA', 100000, 0, 'EXECUTED', $3, now(), now(), now()) RETURNING id`,
      [organizationId, initiativeId, directorId]
    );
    return Number(rows[0].id);
  });
  return { initiativeId, payoutId, organizationId };
}

/** Una persona de otra entidad, hecha Super-Admin, en su propio navegador. */
async function superadmin(browser: Browser, page: Page, isMobile: boolean) {
  const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await context.newPage();
  const errors = trackConsoleErrors(admin);
  const korum: RegisteredEntity = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  return { context, admin, errors, korum };
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

/** Un CIF con dígito de control válido y distinto en cada ejecución: sin él, la factura de la entidad quedaría pendiente (`RECIPIENT_TAX_ID`). */
function validCif(): string {
  for (let number = 2_000_000 + randomInt(7_000_000); ; number += 1) {
    for (const control of '0123456789') {
      const cif = `G${number}${control}`;
      if (validateTaxId(cif).valid) return cif;
    }
  }
}

/** «1.234,56 €» → 123456 céntimos. */
const centsOf = (text: string): number => Math.round(Number(text.replace(/\./g, '').replace(',', '.')) * 100);
/** 123456 céntimos → «1234,56», como se teclea en el formulario. */
const typed = (cents: number): string => `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}`;

test('campaña al 0 % con el dinero en otro destino: Revisiones la enseña, el Super-Admin pone la comisión que correspondía sin pasar del tope y la entidad la ve con su factura', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET cif = $2 WHERE slug = $1`, [entity.slug, validCif()]));
  const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;
  const title = `Recogida solidaria ${stamp}`;
  const { initiativeId, payoutId, organizationId } = await settledCampaign(request, entity, title, true);
  const { context: adminContext, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);

  // --- Revisiones: la liquidación al 0 %, con lo declarado y la confirmación de quien la pidió ---
  await admin.goto('/admin/revisiones#liquidadas');
  const card = admin.getByTestId(`exempt-payout-${payoutId}`);
  await server(card).toBeVisible();
  await expect(card).toContainText(title);
  await expect(card).toContainText(PAYEE);
  await expect(card.getByTestId(`exempt-payout-confirmation-${payoutId}`)).toHaveAttribute('data-confirmation', 'CONFIRMED');
  await expect(card.getByTestId(`exempt-payout-confirmation-${payoutId}`)).toContainText('Confirmado');
  await expect(card).toContainText('Sin justificante de la liquidación (es opcional)');
  await checkPage(admin, isMobile);
  await card.getByTestId(`exempt-payout-breach-${payoutId}`).click();
  await server(admin).toHaveURL(new RegExp(`/admin/entidades/${organizationId}#deuda-manual$`), NAVIGATION);

  // --- La ficha 360º: el tope de la campaña al 0 % es su comisión sobre los 1.000 € recaudados ---
  const form = admin.getByTestId('breach-form');
  await server(form).toBeVisible();
  await form.getByTestId('breach-initiative').selectOption(String(initiativeId));
  await expect(form.getByTestId('breach-kind')).toHaveCount(0);
  await form.getByTestId('breach-reason-EXEMPT_PURPOSE_MISUSE').check();
  // Cada motivo, su tipo (decisión 214): no se elige; el de una campaña al 0 % es la comisión que correspondía, con su IVA y su factura.
  await expect(form.getByTestId('breach-kind')).toHaveAttribute('data-kind', 'COMMISSION');
  await expect(form.getByTestId('breach-kind')).toContainText('Comisión que correspondía');
  await expect(form.getByTestId('breach-kind')).toContainText('factura completa');
  await expect(form.getByRole('radio', { name: /Penalización/ })).toHaveCount(0);
  const hint = form.getByTestId('breach-amount-hint');
  await expect(hint).toContainText(/sobre los 1\.000,00\s€ recaudados/);
  await expect(hint).toContainText(/ya se han puesto 0,00\s€/);
  const capCents = centsOf(/Como mucho ([\d.]+,\d{2})\s€/.exec((await hint.textContent()) ?? '')?.[1] ?? '0');
  expect(capCents).toBeGreaterThanOrEqual(200);

  // Lo que pasa del tope no se envía: el foco va al primer campo con error.
  await form.getByTestId('breach-amount').fill(typed(capCents + 100));
  await form.getByTestId('breach-submit').click();
  await expect(form.getByTestId('breach-amount')).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByTestId('breach-amount')).toBeFocused();
  // La explicación llega a la entidad: sin datos personales.
  const half = Math.floor(capCents / 200) * 100;
  await form.getByTestId('breach-amount').fill(typed(half));
  await form.getByTestId('breach-explanation').fill('Escribid a tesoreria@ampa.example para hablarlo.');
  await form.getByTestId('breach-submit').click();
  await expect(form.getByTestId('breach-explanation')).toHaveAttribute('aria-invalid', 'true');
  await form.getByTestId('breach-explanation').fill(MISUSE);
  await checkPage(admin, isMobile);
  const since = Date.now();
  await form.getByTestId('breach-submit').click();
  await server(admin.getByText(/^DE-\d+: deuda puesta y avisada a la entidad\.$/).first()).toBeVisible();
  const debt = await withE2eDb(async (db) =>
    (await db.query<{ id: number; kind: string; reason: string; original: number; cap: number }>(`SELECT id, "breachKind" AS kind, "breachReason" AS reason, "originalCents" AS original, "breachCapCents" AS cap FROM "EntityDebt" WHERE "initiativeId" = $1 AND origin = 'BREACH'`, [initiativeId])).rows
  );
  expect(debt).toEqual([{ id: expect.any(Number), kind: 'COMMISSION', reason: 'EXEMPT_PURPOSE_MISUSE', original: half, cap: capCents }]);
  const debtId = Number(debt[0]!.id);
  const reference = `DE-${debtId}`;

  // El formulario vuelve a empezar y el tope ya cuenta lo puesto.
  await expect(form.getByTestId('breach-amount')).toHaveValue('');
  await form.getByTestId('breach-initiative').selectOption(String(initiativeId));
  await form.getByTestId('breach-reason-EXEMPT_PURPOSE_MISUSE').check();
  await server(hint).toContainText(new RegExp(`ya se han puesto ${typed(half)}\\s€`));

  // Revisiones ya la enseña junto a la liquidación.
  await admin.goto('/admin/revisiones#liquidadas');
  await server(admin.getByTestId(`exempt-payout-debts-${payoutId}`)).toContainText(`${reference} · comisión que correspondía`);
  const audit = await withE2eDb((db) => db.query(`SELECT "metadataJson" AS meta FROM "AuditLog" WHERE "action" = 'entity_debt.breach_imposed' AND "targetId" = $1`, [String(debtId)]));
  expect(audit.rows[0].meta).toMatchObject({ initiativeId, reason: 'EXEMPT_PURPOSE_MISUSE', kind: 'COMMISSION', amountCents: half, capCents, explanation: MISUSE });
  expect(adminErrors).toEqual([]);
  await adminContext.close();

  // --- La entidad recibe el aviso: la comisión, su IVA dentro y la explicación de KORUM ---
  await runOutbox(request);
  const created = await emailTo(entity.director, since, (text) => text.includes(reference) && text.includes('incumplimiento'));
  expect(created).toContain('Lleva el IVA dentro');
  expect(created).toContain(MISUSE);
  expect(created).toContain(title);

  // --- Liquidaciones: la deuda con su motivo, la explicación, su factura y que nunca se descuenta de una campaña al 0 % ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#deudas`);
  const debts = page.getByTestId('organization-debts');
  await server(debts).toBeVisible();
  await expect(debts).toContainText('salvo las de una campaña al 0 %');
  const row = debts.getByTestId(`organization-debt-${debtId}`);
  await expect(row).toContainText('Comisión que correspondía, puesta por KORUM por un incumplimiento');
  await expect(row.getByTestId(`organization-debt-breach-${debtId}`)).toContainText('el dinero de una campaña al 0 % no fue al destino que declarasteis');
  await expect(row.getByTestId(`organization-debt-breach-${debtId}`)).toContainText(MISUSE);
  await expect(row.getByTestId(`organization-debt-outstanding-${debtId}`)).toContainText(new RegExp(`${typed(half)}\\s€`));
  await expect(row.getByTestId(`organization-debt-vat-${debtId}`)).toContainText(/FAC-\d{4}-\d+/);
  const invoice = row.getByTestId(`organization-debt-invoice-${debtId}`);
  const href = await invoice.getAttribute('href');
  const pdf = await page.request.get(href!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toContain('application/pdf');
  await expect(row.getByTestId(`organization-debt-receipt-${debtId}`)).toHaveCount(0);
  await checkPage(page, isMobile);

  // --- La misma página en catalán ---
  await page.goto(`/ca/panel/${entity.slug}/liquidaciones#deudas`);
  await server(page.getByTestId(`organization-debt-breach-${debtId}`)).toContainText(MISUSE);
  await checkPage(page, isMobile);
  expect(errors).toEqual([]);
});

test('otro incumplimiento: una penalización sin IVA ni factura, con su justificante en PDF', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;
  const title = `Fiesta de invierno ${stamp}`;
  const { initiativeId, organizationId } = await settledCampaign(request, entity, title, false);
  const { context: adminContext, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);

  // --- En una campaña que no es al 0 %, solo cabe «otro incumplimiento», sin tope ---
  await admin.goto(`/admin/entidades/${organizationId}#deuda-manual`);
  const form = admin.getByTestId('breach-form');
  await server(form).toBeVisible();
  await form.getByTestId('breach-initiative').selectOption(String(initiativeId));
  await expect(form.getByTestId('breach-reason-EXEMPT_PURPOSE_MISUSE')).toHaveCount(0);
  await form.getByTestId('breach-reason-OTHER_BREACH').check();
  await expect(form.getByTestId('breach-amount-hint')).toContainText(/Entre 1,00\s€ y 100\.000,00\s€/);
  // Su tipo, una penalización sin IVA ni factura (decisión 214).
  await expect(form.getByTestId('breach-kind')).toHaveAttribute('data-kind', 'PENALTY');
  await expect(form.getByTestId('breach-kind')).toContainText('Penalización por incumplimiento');
  await form.getByTestId('breach-amount').fill('150');
  await form.getByTestId('breach-explanation').fill(PENALTY);
  await checkPage(admin, isMobile);
  const since = Date.now();
  await form.getByTestId('breach-submit').click();
  await server(admin.getByText(/^DE-\d+: deuda puesta y avisada a la entidad\.$/).first()).toBeVisible();
  const debtId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "EntityDebt" WHERE "initiativeId" = $1 AND origin = 'BREACH' AND "breachKind" = 'PENALTY'`, [initiativeId])).rows[0].id));
  const reference = `DE-${debtId}`;
  // Sin factura: una penalización es una indemnización, sin IVA.
  const invoices = await withE2eDb((db) => db.query(`SELECT COUNT(*)::int AS n FROM "Invoice" WHERE "entityDebtId" = $1`, [debtId]));
  expect(invoices.rows[0].n).toBe(0);

  // --- El pop-up de la campaña, en la ficha 360º, dice cuánto suma la penalización al neto y en qué queda sin ella, que es lo que mira el 🚨 (revisión extra del 5.20c3) ---
  await admin.reload();
  const biRow = admin.getByTestId('bi-global').locator('tbody tr', { hasText: title });
  await server(biRow).toBeVisible();
  await biRow.getByTestId('open-popup').click();
  const popup = admin.getByTestId('initiative-popup');
  await server(popup.getByRole('heading', { level: 2, name: title })).toBeVisible();
  await expect(popup.getByTestId(/^popup-(analysis|negative)-breach$/)).toContainText(/150,00\s€ de deudas por incumplimiento/);
  await checkPage(admin, isMobile);
  await admin.keyboard.press('Escape');
  await expect(popup).toBeHidden();

  // --- El Super-Admin también lo descarga, con su registro (quien es de otra entidad recibe un 404: tests/integration/tenant-isolation.spec.ts) ---
  const fromConsole = await admin.request.get(`/api/panel/deudas/${debtId}/justificante?org=${encodeURIComponent(entity.slug)}&lang=es`, { maxRedirects: 0 });
  expect(fromConsole.status()).toBe(200);
  expect(adminErrors).toEqual([]);
  await adminContext.close();

  // --- La entidad recibe el aviso: una penalización, sin IVA, con la explicación ---
  await runOutbox(request);
  const created = await emailTo(entity.director, since, (text) => text.includes(reference) && text.includes('penalización'));
  expect(created).toContain('sin IVA');
  expect(created).toContain(PENALTY);

  // --- Liquidaciones: sin IVA y con su justificante en PDF ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#deudas`);
  const row = page.getByTestId(`organization-debt-${debtId}`);
  await server(row).toContainText('Penalización por un incumplimiento, puesta por KORUM');
  await expect(row.getByTestId(`organization-debt-breach-${debtId}`)).toContainText('otro incumplimiento de las condiciones para entidades');
  await expect(row.getByTestId(`organization-debt-vat-${debtId}`)).toContainText('No lleva IVA');
  await expect(row.getByTestId(`organization-debt-invoice-${debtId}`)).toHaveCount(0);
  const receiptHref = await row.getByTestId(`organization-debt-receipt-${debtId}`).getAttribute('href');
  const receipt = await page.request.get(receiptHref!);
  expect(receipt.status()).toBe(200);
  expect(receipt.headers()['content-type']).toContain('application/pdf');
  expect(receipt.headers()['content-disposition']).toContain(`justificante-penalizacion-${reference}.pdf`);
  await checkPage(page, isMobile);
  const downloaded = await withE2eDb((db) => db.query(`SELECT COUNT(*)::int AS n FROM "AuditLog" WHERE "action" = 'entity_debt.receipt_downloaded' AND "targetId" = $1`, [String(debtId)]));
  expect(downloaded.rows[0].n).toBe(2);
  expect(errors).toEqual([]);
});
