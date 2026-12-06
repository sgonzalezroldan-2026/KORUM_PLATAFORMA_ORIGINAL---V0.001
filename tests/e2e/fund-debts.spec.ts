import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { mockNotificationSecrets } from '@/services/payments/provider-factory';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { emailTo, uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * Sprint 5.20c2b · Deudas del Fondo de actividades, umbrales propios de cada entidad y coste por devolución propio (QA-PAY27b), como personas reales con cobros
 * simulados:
 * - Una entidad con una deuda de 25 € liquida su Fondo de 100 €: el panel lo dice antes de pedirla, la firma lo enseña, a su cuenta llegan 75 € y el historial,
 *   el email y el justificante dicen lo descontado.
 * - Otra, suspendida por una deuda vencida de 100 € y sin los documentos verificados, liquida su Fondo de 100 €: la deuda se lo lleva todo, la plataforma la
 *   cierra sin firmas y la suspensión se levanta sola (decisión 207). Su campaña al 0 % conseguida queda parada: no se ofrece pedirla (decisión 211).
 * - El Super-Admin pone a una entidad un coste por devolución propio (le llega como un cambio de tarifas) y unos umbrales de deuda más exigentes: el suelo no
 *   se pasa, el motivo es obligatorio y la entidad recibe el email y lo ve en Liquidaciones.
 * Escritorio y 430 px, axe, sin textos sin traducir ni errores de consola.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const CLAIM = 'El evento anunciado no se celebró y no se avisó a las familias; no consta ninguna lectura del QR.';
const PURPOSE = 'Material para las colonias de primavera y la merienda de la fiesta de fin de curso';
const RULES_REASON = 'Dos deudas anteriores pagadas tarde y un acuerdo de pago incumplido en este curso (condiciones, punto 7.6).';

test.describe.configure({ timeout: 420_000 });

const provider = new MockPaycometProvider({ secrets: mockNotificationSecrets(String(E2E_SERVER_ENV.DATA_HMAC_SECRET)) });

async function notify(request: APIRequestContext, kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) {
  const { rawBody, contentType } = provider.buildNotification({ kind, order, amountCents });
  const response = await request.post('/api/webhooks/paycomet', { data: rawBody, headers: { 'content-type': contentType } });
  expect(response.status()).toBe(200);
}

/** Pasa una tarea como lo haría el cron (con su secreto), en una ejecución propia: la del hueco actual puede haberla gastado otra prueba. */
async function runCron(request: APIRequestContext, type: 'MASS_REFUND' | 'CREDIT_POOL_EXPIRY' | 'OUTBOX_DISPATCH', slug: string) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, $2::"JobType", '{}', now(), now())`, [`${type}:e2e-${randomUUID()}`, type]));
  const response = await request.get(`/api/cron/${slug}`, { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

/** Copia una campaña de presupuesto de la semilla (Cervantes) a la entidad de la prueba, abierta y sin nada recaudado. */
async function openCampaign(slug: string, title: string, goalCents: number): Promise<{ initiativeId: number; organizationId: string }> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, $4, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id, "organizationId"`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, title, goalCents]
    );
    return { initiativeId: Number(rows[0].id), organizationId: String(rows[0].organizationId) };
  });
}

/**
 * El Fondo de actividades de la entidad con 100 €: un comercio dona (nivel más bajo, 100 € + gestión) a una campaña que fracasa; su dinero espera en la bolsa,
 * la bolsa vence y la tarea diaria lo pasa al Fondo. Se hace antes que cualquier otra campaña abierta: si no, la bolsa se colocaría en ella.
 */
async function fundOfOneHundred(browser: Browser, page: Page, request: APIRequestContext, slug: string, stamp: string) {
  const { initiativeId } = await openCampaign(slug, `Toldos para el patio ${stamp}`, 400_000);
  const shopContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  const shop = await shopContext.newPage();
  const shopErrors = trackConsoleErrors(shop);
  const name = `Papelería Nube ${stamp}`;
  await shop.goto(`/${slug}/comercios`);
  await shop.getByTestId('sponsor-campaign-cta').first().click();
  await expect(shop).toHaveURL(/\/iniciativas\/\d+\/aportar\?modo=comercio$/, NAVIGATION);
  const modal = shop.locator('#checkout-modal');
  await expect(modal).toBeVisible(NAVIGATION);
  await modal.getByLabel('Nombre comercial').fill(name);
  await modal.getByLabel('CIF o NIF de facturación').fill('B-12345674');
  await modal.getByLabel('Persona de contacto').fill('Iván Sanz');
  await modal.getByLabel('Teléfono').fill('600 44 55 66');
  await modal.getByLabel('Email para enviarte tus documentos').fill(uniqueEmail('nube'));
  await modal.getByLabel('Dirección del comercio').fill('Calle Mayor 12, 28013 Madrid');
  await modal.getByRole('group', { name: '1. Elige el importe de tu donación' }).locator('label').first().click();
  await modal.locator('#chk-form-comercio').getByTestId('payment-terms-check').check();
  await modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
  await expect(shop).toHaveURL(/\/aportar\/simulador\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
  await shop.getByRole('button', { name: 'Confirmar el pago' }).click();
  await expect(shop).toHaveURL(/\/aportar\/resultado\?pedido=KS/, NAVIGATION);
  expect(shopErrors).toEqual([]);
  await shopContext.close();
  await expect.poll(async () => (await withE2eDb((db) => db.query<{ status: string }>(`SELECT status FROM "Sponsor" WHERE name = $1`, [name]))).rows[0]?.status, { timeout: 15_000 }).toBe('APPROVED');
  await withE2eDb((db) => db.query(`UPDATE "Initiative" SET status = 'REFUNDING' WHERE id = $1`, [initiativeId]));
  await runCron(request, 'MASS_REFUND', 'mass-refund');
  await withE2eDb((db) => db.query(`UPDATE "Sponsor" SET "creditPoolAt" = now() - interval '61 days' WHERE name = $1 AND status = 'CREDIT_POOL'`, [name]));
  await runCron(request, 'CREDIT_POOL_EXPIRY', 'credit-pool-expiry');
  await expect
    .poll(async () => Number((await withE2eDb((db) => db.query(`SELECT COALESCE(SUM("amountCents"), 0) AS cents FROM "ActivityFundDeposit" d JOIN "Organization" o ON o.id = d."organizationId" WHERE o.slug = $1`, [slug]))).rows[0].cents), { timeout: 15_000 })
    .toBe(10_000);
}

/**
 * Una deuda de la entidad: un cobro de su campaña ya liquidada (más 1,80 € de aportación voluntaria) que el banco devuelve, y el Super-Admin cierra el caso
 * reclamándole lo que llegó a la campaña. Devuelve el identificador de la deuda.
 */
async function claimDebt(admin: Page, request: APIRequestContext, slug: string, title: string, amountCents: number): Promise<number> {
  const { initiativeId, organizationId } = await openCampaign(slug, title, 100_000);
  const order = `KD${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "Contribution" ("organizationId", "initiativeId", "fiscalYear", "type", "amountCents", "guaranteeContributionCents", "totalChargedCents", "paymentMethod", "paycometOrder", "status", "guestEmail")
       VALUES ($1, $2, EXTRACT(YEAR FROM now())::int, 'DONATION', $5, 180, $6, 'BIZUM', $3, 'PENDING', $4)`,
      [organizationId, initiativeId, order, `familia-${randomUUID().slice(0, 8)}@familias.example`, amountCents, amountCents + 180]
    )
  );
  await notify(request, 'PAYMENT', order, amountCents + 180);
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "EscrowPayout" ("organizationId", "initiativeId", "destinationType", "beneficiaryName", "netPaidCents", "korumFeeSettledCents", "status", "purposeConfirmedAt", "updatedAt")
       VALUES ($1, $2, 'ORGANIZATION', 'AMPA', $3, 0, 'EXECUTED', now(), now())`,
      [organizationId, initiativeId, amountCents]
    )
  );
  await notify(request, 'CHARGEBACK', order, amountCents + 180);
  const caseId = await withE2eDb(async (db) => Number((await db.query(`SELECT c.id FROM "ChargebackCase" c JOIN "Contribution" k ON k.id = c."contributionId" WHERE k."paycometOrder" = $1`, [order])).rows[0].id));
  await admin.goto('/admin/contracargos');
  const claim = admin.getByTestId(`chargeback-case-${caseId}`);
  await server(claim).toBeVisible();
  await claim.getByTestId(`chargeback-outcome-${caseId}-CLAIMED_FROM_ENTITY`).check();
  await claim.getByTestId(`chargeback-reason-${caseId}`).selectOption('EVENT_NOT_HELD');
  await claim.getByTestId(`chargeback-explanation-${caseId}`).fill(CLAIM);
  await claim.getByTestId(`chargeback-submit-${caseId}`).click();
  await server(admin.getByTestId(`chargeback-result-${caseId}`)).toContainText('Se reclama a la entidad');
  // La campaña de la reclamación ya no recauda.
  await withE2eDb((db) => db.query(`UPDATE "Initiative" SET status = 'CLOSED' WHERE id = $1`, [initiativeId]));
  return withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "EntityDebt" WHERE "chargebackCaseId" = $1`, [caseId])).rows[0].id));
}

/** Una persona de otra entidad, hecha Super-Admin, en su propio navegador. */
async function superadmin(browser: Browser, page: Page, isMobile: boolean) {
  const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await context.newPage();
  const errors = trackConsoleErrors(admin);
  const korum: RegisteredEntity = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  return { context, admin, errors };
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

test('el Fondo de actividades paga primero la deuda: aviso antes de pedirla, firma con lo descontado, historial, email y justificante; la deuda queda saldada', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  // Titular verificado y con firma única: la liquidación sale con una sola firma.
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2, "signatureMode" = 'SINGLE' WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;
  await fundOfOneHundred(browser, page, request, entity.slug, stamp);
  const { context: adminContext, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);
  const debtId = await claimDebt(admin, request, entity.slug, `Merienda de otoño ${stamp}`, 2_500);
  expect(adminErrors).toEqual([]);
  await adminContext.close();

  // --- El Fondo lo dice antes de pedirla: de los 100 € se descuentan los 25 € de la deuda y a la cuenta llegan 75 € ---
  await page.goto(`/panel/${entity.slug}/fondo`);
  const debt = page.getByTestId('fund-debt');
  await server(debt).toContainText(/De esta liquidación se descontarían 25,00\s€ de lo que la entidad debe a KORUM: a vuestra cuenta llegarían 75,00\s€\./);
  await expect(debt.getByRole('link', { name: 'Ver lo que debéis a KORUM' })).toHaveAttribute('href', `/panel/${entity.slug}/liquidaciones#deudas`);
  await checkPage(page, isMobile);

  // --- Pedirla con su destino: lo pendiente dice lo que se descuenta ---
  const form = page.getByTestId('fund-request');
  await server(form).toContainText(/Hoy podéis liquidar 100,00\s€/);
  await form.getByLabel('Para qué se usará el dinero').fill(PURPOSE);
  const since = Date.now();
  await form.getByRole('button', { name: /Pedir la liquidación/ }).click();
  await server(page.getByTestId('approvals-notice')).toContainText('Liquidación pedida');
  await expect(page.getByTestId('fund-pending-debt')).toContainText(/Se descuentan 25,00\s€ de lo que la entidad debe a KORUM: a vuestra cuenta llegan 75,00\s€\./);

  // --- La firma enseña lo descontado (entra en lo firmado) ---
  const text = await emailTo(entity.director, since, (body) => body.includes('Liquidar el Fondo de actividades'));
  const link = /https?:\/\/\S+\/firmar#t=[A-Za-z0-9_-]+/.exec(text)?.[0];
  const otp = /Tu código de 6 dígitos: (\d{6})/.exec(text)?.[1];
  expect(link, 'enlace de firma').toBeTruthy();
  expect(otp, 'código de firma').toBeTruthy();
  const url = new URL(link!);
  await page.goto(url.pathname + url.hash);
  await server(page.getByTestId('sign-fund-debt')).toContainText(/De este importe se descuentan 25,00\s€ de lo que la entidad debe a KORUM: a la cuenta de la entidad llegan 75,00\s€\./);
  await checkPage(page, isMobile);
  await page.getByLabel('Código de 6 dígitos del email').fill(otp!);
  await page.getByRole('button', { name: 'Firmar' }).click();
  await server(page.getByRole('heading', { name: '¡Firma completa!' })).toBeVisible();

  // --- Historial: enviada, con lo descontado y su justificante; la deuda ya no está ---
  await page.goto(`/panel/${entity.slug}/fondo`);
  const history = page.getByTestId('fund-history');
  await server(history).toContainText('Enviada a vuestra cuenta');
  await expect(history).toContainText(/Descontado de lo que la entidad debía a KORUM: 25,00\s€ · a vuestra cuenta: 75,00\s€/);
  const download = page.waitForEvent('download');
  await page.getByTestId('fund-receipt').click();
  expect((await download).suggestedFilename()).toMatch(/^justificante-fondo-FA-\d+\.pdf$/);
  await checkPage(page, isMobile);
  await page.goto(`/panel/${entity.slug}/liquidaciones`);
  // Sin deudas ni pagos desde el panel, Liquidaciones ya no enseña el bloque de deudas.
  await server(page.getByRole('heading', { level: 1, name: 'Liquidaciones de las campañas conseguidas' })).toBeVisible();
  await expect(page.getByTestId('organization-debts')).toHaveCount(0);

  // --- Quien firma recibe lo descontado por email ---
  await runCron(request, 'OUTBOX_DISPATCH', 'outbox-dispatch');
  const collected = await emailTo(entity.director, since, (body) => body.includes('Al liquidar vuestro Fondo de actividades'));
  expect(collected).toMatch(/se han descontado 25,00\s€ para pagar lo que debéis a KORUM\. La entidad recibe 75,00\s€/);

  // --- En el libro: 75 € para la entidad, 25 € para la deuda; a PAYCOMET solo van los 75 € ---
  const { rows } = await withE2eDb((db) =>
    db.query(
      `SELECT p."amountCents" AS amount, p."debtCollectedCents" AS collected, p.status, d."outstandingCents" AS outstanding,
              (SELECT SUM(s."amountCents" - s."debtCents") FROM "ActivityFundSplit" s WHERE s."payoutId" = p.id)::int AS sent
       FROM "ActivityFundPayout" p JOIN "EntityDebt" d ON d."organizationId" = p."organizationId" WHERE d.id = $1`,
      [debtId]
    )
  );
  expect(rows[0]).toEqual({ amount: 10_000, collected: 2_500, status: 'EXECUTED', outstanding: 0, sent: 7_500 });
  expect(errors).toEqual([]);
});

test('suspendida por una deuda vencida que se lleva todo el Fondo: la liquidación se cierra sola, sin firmas ni documentos, y la suspensión se levanta (decisión 207)', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;
  await fundOfOneHundred(browser, page, request, entity.slug, stamp);
  const { context: adminContext, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);
  const debtId = await claimDebt(admin, request, entity.slug, `Salida al teatro ${stamp}`, 10_000);
  expect(adminErrors).toEqual([]);
  await adminContext.close();

  // --- La deuda vence sin pagarse y KORUM suspende la entidad por ella (se simula en la base: el plazo no se puede adelantar) ---
  await withE2eDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    await db.query(`UPDATE "EntityDebt" SET "noticeAt" = now() - interval '40 days', "dueAt" = now() - interval '10 days', "originalDueAt" = now() - interval '10 days', "originalFullCollectionAt" = now() + interval '20 days' WHERE id = $1`, [debtId]);
    await db.query('COMMIT');
    await db.query(
      `INSERT INTO "OrganizationSuspension" ("organizationId", "reason", "facts", "hidesPublic", "createdById") SELECT id, 'OVERDUE_DEBT'::"SuspensionReason", $2, false, 'e2e-superadmin' FROM "Organization" WHERE slug = $1`,
      [entity.slug, `La deuda DE-${debtId} venció hace 10 días sin pagarse.`]
    );
  });
  // Y tiene una campaña al 0 % conseguida (se simula en la base: llegar a ella pide la revisión de KORUM y los cobros).
  const exempt = await openCampaign(entity.slug, `Recogida para el banco de alimentos ${stamp}`, 5_000);
  await withE2eDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    await db.query(
      `UPDATE "Initiative" SET "status" = 'GOAL_REACHED'::"InitiativeStatus", "bracketFeeCents" = 0, "exemptPurposeType" = 'NGO_DONATION'::"ExemptPurposeType", "exemptPayeeName" = 'Banco de Alimentos', "firstPayinAt" = now() - interval '10 days' WHERE id = $1`,
      [exempt.initiativeId]
    );
    await db.query('COMMIT');
  });

  // --- Liquidaciones explica que cada liquidación paga primero la deuda ---
  await page.goto(`/panel/${entity.slug}/liquidaciones`);
  await server(page.getByTestId('organization-debts-suspended')).toContainText('cada liquidación (de una campaña, un evento o una venta de vales, o del Fondo de actividades, también la entrega automática) descuenta primero toda la deuda que quepa, salvo la de una campaña al 0 %, que nunca paga deudas');
  // La campaña al 0 % queda parada: lo dice su tarjeta, sin el formulario para pedirla ni su entrega automática ni su plazo (decisión 211; revisión extra del 5.20c3).
  await expect(page.getByTestId(`payout-blockers-${exempt.initiativeId}`)).toContainText('Con la entidad o la campaña suspendidas, esta campaña al 0 % no se puede liquidar');
  await expect(page.getByTestId(`payout-form-${exempt.initiativeId}`)).toHaveCount(0);
  await expect(page.getByTestId(`payout-auto-delivery-${exempt.initiativeId}`)).toHaveCount(0);
  await expect(page.getByTestId(`payout-window-${exempt.initiativeId}`)).toHaveCount(0);
  await checkPage(page, isMobile);

  // --- El Fondo: la deuda se lo lleva todo; sin documentos verificados se puede pedir igual, porque no sale dinero ---
  await page.goto(`/panel/${entity.slug}/fondo`);
  await server(page.getByTestId('fund-debt')).toContainText(/Lo que hay en el Fondo \(100,00\s€\) se descontaría entero de lo que la entidad debe a KORUM/);
  const form = page.getByTestId('fund-request');
  await expect(form).toContainText(/Hoy hay 100,00\s€ en el Fondo y se descuentan enteros de lo que la entidad debe a KORUM/);
  await expect(form).toContainText('Al pedirla, la plataforma la cierra sola, sin firmas');
  await checkPage(page, isMobile);
  await form.getByLabel('Para qué se usará el dinero').fill(PURPOSE);
  await form.getByRole('button', { name: /Descontarlo de la deuda/ }).click();
  const notice = page.getByTestId('approvals-notice');
  await server(notice).toContainText(/Hecho: se han descontado 100,00\s€ de lo que la entidad debe a KORUM y la liquidación queda cerrada\./);
  await expect(notice).toBeFocused();

  // --- Historial: cerrada por la deuda, con su justificante; la suspensión se ha levantado sola ---
  await page.reload();
  const history = page.getByTestId('fund-history');
  await server(history).toContainText('Cerrada por la deuda');
  await expect(history).toContainText(/Descontado de lo que la entidad debía a KORUM: 100,00\s€ · a vuestra cuenta: 0,00\s€/);
  await expect(page.getByTestId('suspension-banner')).toHaveCount(0);
  const download = page.waitForEvent('download');
  await page.getByTestId('fund-receipt').click();
  expect((await download).suggestedFilename()).toMatch(/^justificante-fondo-FA-\d+\.pdf$/);
  await checkPage(page, isMobile);
  const { rows } = await withE2eDb((db) =>
    db.query(
      `SELECT p.status, p."closedByDebtAt" IS NOT NULL AS closed, (SELECT COUNT(*) FROM "DoubleCheckSignature" g WHERE g."fundPayoutId" = p.id)::int AS signatures,
              d."settledAt" IS NOT NULL AS settled, s."liftedByDebtPayment" AS lifted
       FROM "ActivityFundPayout" p JOIN "EntityDebt" d ON d."organizationId" = p."organizationId" JOIN "OrganizationSuspension" s ON s."organizationId" = p."organizationId" WHERE d.id = $1`,
      [debtId]
    )
  );
  expect(rows[0]).toEqual({ status: 'EXECUTED', closed: true, signatures: 0, settled: true, lifted: true });

  // --- La misma página en catalán ---
  await page.goto(`/ca/panel/${entity.slug}/fondo`);
  await server(page.getByTestId('fund-history')).toContainText('Tancada pel deute');
  await checkPage(page, isMobile);
  expect(errors).toEqual([]);
});

test('ficha 360º: coste por devolución propio (aviso de tarifa) y umbrales de deuda más exigentes, con su suelo, su motivo, su email y su nota en Liquidaciones', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const organizationId = await withE2eDb(async (db) => String((await db.query(`SELECT id FROM "Organization" WHERE slug = $1`, [entity.slug])).rows[0].id));
  const { context: adminContext, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);
  const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;
  await claimDebt(admin, request, entity.slug, `Excursión al museo ${stamp}`, 500);

  // --- Coste por devolución propio: es una tarifa y la entidad recibe el aviso ---
  await admin.goto(`/admin/entidades/${organizationId}#coste-devolucion`);
  const fee = admin.getByTestId('refund-fee-own');
  await server(fee.getByTestId('refund-fee-own-status')).toContainText('sin coste propio; aplica el general');
  await fee.getByTestId('refund-fee-own-input').fill('0,45');
  const since = Date.now();
  await fee.getByTestId('refund-fee-own-save').click();
  await server(fee.getByTestId('refund-fee-own-status')).toContainText(/la entidad tiene su propio coste, 0,45\s€ por devolución/);
  await runCron(request, 'OUTBOX_DISPATCH', 'outbox-dispatch');
  const tariff = await emailTo(entity.director, since, (body) => body.includes('Coste de PAYCOMET por cada devolución que provoquéis'));
  expect(tariff).toMatch(/0,45\s€/);

  // --- Umbrales propios: el suelo no se pasa y el motivo es obligatorio ---
  const rules = admin.getByTestId('debt-rules-own');
  await expect(rules.getByTestId('debt-rules-own-status')).toContainText('Ahora sigue los generales.');
  await rules.getByTestId('debt-rules-own-termDays').fill('14');
  await rules.getByTestId('debt-rules-own-fullCollectionDays').fill('45');
  await rules.getByTestId('debt-rules-own-smallCents').fill('150');
  await rules.getByTestId('debt-rules-own-inTermBps').fill('30');
  await rules.getByTestId('debt-rules-own-overdueBps').fill('60');
  await rules.getByTestId('debt-rules-own-save').click();
  await expect(rules.getByTestId('debt-rules-own-termDays')).toHaveAttribute('aria-invalid', 'true');
  await expect(rules.getByTestId('debt-rules-own-termDays')).toBeFocused();
  await rules.getByTestId('debt-rules-own-termDays').fill('20');
  await expect(rules.getByTestId('debt-rules-own-notice')).toContainText('5 umbrales quedan más exigentes que los que se le aplican');
  await rules.getByTestId('debt-rules-own-save').click();
  await expect(rules.getByTestId('debt-rules-own-explanation')).toHaveAttribute('aria-invalid', 'true');
  await expect(rules.getByTestId('debt-rules-own-explanation')).toBeFocused();
  await rules.getByTestId('debt-rules-own-explanation').fill(RULES_REASON);
  const rulesSince = Date.now();
  await rules.getByTestId('debt-rules-own-save').click();
  await server(rules.getByTestId('debt-rules-own-status')).toContainText('Ahora tiene umbrales propios.');
  await expect(rules.getByTestId('debt-rules-own-status')).toBeFocused();
  await checkPage(admin, isMobile);
  const audit = await withE2eDb((db) => db.query(`SELECT "metadataJson" AS meta FROM "AuditLog" WHERE "action" = 'organization.debt_rules_updated' AND "organizationId" = $1`, [organizationId]));
  expect(audit.rows[0].meta).toMatchObject({ explanation: RULES_REASON, stricter: ['termDays', 'fullCollectionDays', 'smallCents', 'inTermBps', 'overdueBps'] });
  expect(adminErrors).toEqual([]);
  await adminContext.close();

  // --- La entidad recibe el email con los valores y el motivo, y lo ve en Liquidaciones ---
  await runCron(request, 'OUTBOX_DISPATCH', 'outbox-dispatch');
  const changed = await emailTo(entity.director, rulesSince, (body) => body.includes('KORUM ha fijado para vuestra entidad unos umbrales de deuda propios'));
  expect(changed).toContain(`Motivo de KORUM: ${RULES_REASON}`);
  expect(changed).toContain('podéis pedir que se revisen');
  await page.goto(`/panel/${entity.slug}/liquidaciones`);
  await server(page.getByTestId('organization-debts-own-rules')).toContainText('Estos umbrales son los particulares de vuestra entidad');
  await checkPage(page, isMobile);
  expect(errors).toEqual([]);
});
