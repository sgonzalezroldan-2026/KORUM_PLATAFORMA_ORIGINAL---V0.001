import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mockNotificationSecrets } from '@/services/payments/provider-factory';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { emailTo, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.20c · Deudas de la entidad con KORUM (QA-PAY20), en el navegador. Un contracargo de algo ya liquidado se cierra reclamándolo a la entidad: nace su deuda
 * (DE-n), quien firma recibe el aviso con su plazo y la consola la enseña en «Deudas»; el panel la enseña en Liquidaciones. Vencida, no deja publicar y el panel lo
 * dice. El Super-Admin la rebaja (con motivo y explicación), levanta el bloqueo y amplía el plazo, y quien firma recibe cada cambio por email. Una deuda se
 * descuenta sola de la liquidación de una campaña conseguida: Liquidaciones lo dice antes de pedirla (es, ca y en) y el historial enseña lo descontado. En
 * escritorio, además, los umbrales del motor de reglas. axe, 430 px, sin textos sin traducir ni errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const CLAIM = 'El evento anunciado no se celebró y no se avisó a las familias; no consta ninguna lectura del QR.';
const REDUCE = 'Revisado el caso con la entidad: una parte del importe se devolvió a la familia por otra vía.';
const LIFT = 'La entidad ha propuesto pagarla en dos plazos y lo hemos aceptado mientras tanto.';
const EXTEND = 'Acordado con la entidad un plazo nuevo para pagar el resto de la deuda.';
test.describe.configure({ timeout: 300_000 });

const provider = new MockPaycometProvider({ secrets: mockNotificationSecrets(String(E2E_SERVER_ENV.DATA_HMAC_SECRET)) });

async function notify(request: APIRequestContext, kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) {
  const { rawBody, contentType } = provider.buildNotification({ kind, order, amountCents });
  const response = await request.post('/api/webhooks/paycomet', { data: rawBody, headers: { 'content-type': contentType } });
  expect(response.status()).toBe(200);
}

async function runOutbox(request: APIRequestContext) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'OUTBOX_DISPATCH'::"JobType", '{}', now(), now())`, [`OUTBOX_DISPATCH:e2e-${randomUUID()}`]));
  const response = await request.get('/api/cron/outbox-dispatch', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

/**
 * Una campaña de la entidad, ya liquidada, con un cobro de lo que llega a la campaña (25 € por defecto) más 1,80 € de aportación voluntaria, que después se
 * reclama con la tarjeta.
 */
async function chargebackOfSettledCampaign(request: APIRequestContext, slug: string, title: string, amountCents = 2_500): Promise<number> {
  const { initiativeId, organizationId } = await withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 100000, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id, "organizationId"`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, title]
    );
    return { initiativeId: Number(rows[0].id), organizationId: String(rows[0].organizationId) };
  });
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
  return withE2eDb(async (db) => Number((await db.query(`SELECT c.id FROM "ChargebackCase" c JOIN "Contribution" k ON k.id = c."contributionId" WHERE k."paycometOrder" = $1`, [order])).rows[0].id));
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

/** Un día civil (AAAA-MM-DD) unos días después de otro. */
function daysAfter(day: string, days: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

test('deuda de la entidad: nace al reclamar un contracargo → aviso, consola y panel → vencida no deja publicar → rebajarla, levantar el bloqueo y ampliar el plazo, con sus emails', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await adminContext.newPage();
  const adminErrors = trackConsoleErrors(admin);
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  const title = `Salida al teatro ${testInfo.project.name} ${Date.now().toString(36)}`;
  const caseId = await chargebackOfSettledCampaign(request, entity.slug, title);

  // --- El Super-Admin cierra el contracargo reclamando a la entidad lo que llegó a la campaña: nace la deuda ---
  await admin.goto('/admin/contracargos');
  const claim = admin.getByTestId(`chargeback-case-${caseId}`);
  await server(claim).toBeVisible();
  await claim.getByTestId(`chargeback-outcome-${caseId}-CLAIMED_FROM_ENTITY`).check();
  await claim.getByTestId(`chargeback-reason-${caseId}`).selectOption('EVENT_NOT_HELD');
  await claim.getByTestId(`chargeback-explanation-${caseId}`).fill(CLAIM);
  const since = Date.now();
  await claim.getByTestId(`chargeback-submit-${caseId}`).click();
  await server(admin.getByTestId(`chargeback-result-${caseId}`)).toContainText('Se reclama a la entidad');
  const debtId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "EntityDebt" WHERE "chargebackCaseId" = $1`, [caseId])).rows[0].id));
  const reference = `DE-${debtId}`;

  // --- Quien firma recibe el aviso: cuánto, de dónde sale, su plazo y que se descuenta sola ---
  await runOutbox(request);
  const created = await emailTo(entity.director, since, (text) => text.includes(reference) && text.includes('se descuenta sola'));
  expect(created).toMatch(/25,00\s€/);
  expect(created).toContain(title);
  expect(created).toContain(`/panel/${entity.slug}/liquidaciones#deudas`);

  // --- La consola: el enlace con las vivas y la ficha de la deuda ---
  await admin.goto('/admin');
  await server(admin.getByTestId('nav-debts')).toContainText(/Deudas \(\d+ vivas?\)/);
  await admin.getByTestId('nav-debts').click();
  await server(admin).toHaveURL(/\/admin\/deudas$/);
  const card = admin.getByTestId(`debt-${debtId}`);
  await server(card).toBeVisible();
  await expect(card).toContainText(reference);
  await expect(card).toContainText(title);
  await expect(card.getByTestId(`debt-outstanding-${debtId}`)).toContainText(/25,00\s€/);
  await expect(card.getByTestId(`debt-stage-${debtId}`)).toContainText('En plazo');
  await expect(card.getByTestId(`debt-block-${debtId}`)).toContainText('Esta deuda no bloquea');
  await checkPage(admin, isMobile);

  // --- El panel: Liquidaciones enseña lo que se debe, su plazo y a quién escribir; en plazo no bloquea nada ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#deudas`);
  const debts = page.getByTestId('organization-debts');
  await server(debts).toBeVisible();
  await expect(debts.getByTestId(`organization-debt-${debtId}`)).toContainText(`Reclamado tras el contracargo CB-${caseId}`);
  await expect(debts.getByTestId(`organization-debt-stage-${debtId}`)).toContainText('En plazo');
  await expect(debts.getByTestId('organization-debts-total')).toContainText(/25,00\s€/);
  await expect(debts.getByTestId('organization-debts-blocked')).toHaveCount(0);
  await expect(debts.getByTestId('organization-debts-support')).toHaveAttribute('href', `/panel/${entity.slug}/soporte`);
  await checkPage(page, isMobile);

  // --- Pasan 40 días sin pagarla (se simula en la base: el aviso y el plazo de una deuda no se pueden adelantar) ---
  await withE2eDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    await db.query(`UPDATE "EntityDebt" SET "noticeAt" = now() - interval '40 days', "dueAt" = now() - interval '10 days', "originalDueAt" = now() - interval '10 days', "originalFullCollectionAt" = now() + interval '20 days' WHERE id = $1`, [debtId]);
    await db.query('COMMIT');
  });
  await page.reload();
  await server(page.getByTestId('organization-debts-blocked')).toContainText('no podéis publicar nada nuevo');
  await expect(page.getByTestId(`organization-debt-stage-${debtId}`)).toContainText('Vencida');
  await checkPage(page, isMobile);
  // El Estudio lo explica junto al botón de publicar de un borrador nuevo, que no publica.
  await page.goto(`/panel/${entity.slug}/estudio?nueva=presupuesto&plantilla=playground`);
  await server(page.getByTestId('studio-blockers')).toContainText('Tenéis una deuda vencida con KORUM');
  await expect(page.getByTestId('studio-publish')).toBeDisabled();
  await expect(page.getByTestId('studio-debt-link')).toHaveAttribute('href', `/panel/${entity.slug}/liquidaciones#deudas`);
  await admin.reload();
  await server(card.getByTestId(`debt-stage-${debtId}`)).toContainText('Vencida');
  await expect(card.getByTestId(`debt-block-${debtId}`)).toContainText('Bloqueado');

  // --- Rebajarla: el motivo, el importe y la explicación son obligatorios ---
  await card.getByTestId(`debt-action-${debtId}-REDUCE`).check();
  await card.getByTestId(`debt-submit-${debtId}`).click();
  await expect(card.getByText('Escribe al menos 20 caracteres.')).toBeVisible();
  await expect(card.getByTestId(`debt-reason-${debtId}`)).toHaveAttribute('aria-invalid', 'true');
  await expect(card.getByTestId(`debt-amount-${debtId}`)).toHaveAttribute('aria-invalid', 'true');
  await card.getByTestId(`debt-reason-${debtId}`).selectOption('CASE_REVIEW');
  await card.getByTestId(`debt-amount-${debtId}`).fill('5');
  await card.getByTestId(`debt-explanation-${debtId}`).fill(REDUCE);
  await checkPage(admin, isMobile);
  const reducedSince = Date.now();
  await card.getByTestId(`debt-submit-${debtId}`).click();
  await server(card.getByTestId(`debt-outstanding-${debtId}`)).toContainText(/20,00\s€/);
  await expect(card.getByTestId(`debt-movements-${debtId}`)).toContainText(/5,00\s€/);
  // El formulario vuelve a empezar: un segundo clic no repite la rebaja.
  await expect(card.getByTestId(`debt-submit-${debtId}`)).toBeDisabled();
  await expect(card.getByTestId(`debt-explanation-${debtId}`)).toHaveCount(0);

  // --- Levantar el bloqueo: sigue vencida, pero ya puede publicar ---
  await card.getByTestId(`debt-action-${debtId}-LIFT_BLOCK`).check();
  await card.getByTestId(`debt-explanation-${debtId}`).fill(LIFT);
  await card.getByTestId(`debt-submit-${debtId}`).click();
  await server(card.getByTestId(`debt-block-${debtId}`)).toContainText('Bloqueo levantado');
  await expect(card.getByTestId(`debt-action-${debtId}-LIFT_BLOCK`)).toHaveCount(0);
  await page.goto(`/panel/${entity.slug}/liquidaciones#deudas`);
  await server(page.getByTestId('organization-debts')).toBeVisible();
  await expect(page.getByTestId('organization-debts-blocked')).toHaveCount(0);
  await expect(page.getByTestId('organization-debts-total')).toContainText(/20,00\s€/);

  // --- Ampliar el plazo: vuelve a estar en plazo ---
  await card.getByTestId(`debt-action-${debtId}-EXTEND`).check();
  const dueField = card.getByTestId(`debt-due-on-${debtId}`);
  const newDue = daysAfter((await dueField.getAttribute('min'))!, 10);
  await dueField.fill(newDue);
  await card.getByTestId(`debt-explanation-${debtId}`).fill(EXTEND);
  await card.getByTestId(`debt-submit-${debtId}`).click();
  await server(card.getByTestId(`debt-stage-${debtId}`)).toContainText('En plazo');
  await checkPage(admin, isMobile);

  // --- Quien firma recibe cada cambio, con la explicación de KORUM y lo que queda ---
  await runOutbox(request);
  const reduced = await emailTo(entity.director, reducedSince, (text) => text.includes(reference) && text.includes('ha rebajado en'));
  expect(reduced).toMatch(/5,00\s€/);
  expect(reduced).toContain(REDUCE);
  expect(reduced).toMatch(/Os quedan por pagar 20,00\s€/);
  const lifted = await emailTo(entity.director, reducedSince, (text) => text.includes(reference) && text.includes('ha levantado el bloqueo'));
  expect(lifted).toContain(LIFT);
  const extended = await emailTo(entity.director, reducedSince, (text) => text.includes(reference) && text.includes('ha ampliado hasta'));
  expect(extended).toContain(EXTEND);
  const audit = await withE2eDb((db) => db.query(`SELECT "action" FROM "AuditLog" WHERE "targetType" = 'EntityDebt' AND "targetId" = $1 AND "action" LIKE 'entity_debt.%' ORDER BY id`, [String(debtId)]));
  expect(audit.rows.map((row) => row.action)).toEqual(['entity_debt.created', 'entity_debt.forgiven', 'entity_debt.block_lifted', 'entity_debt.extended']);

  // --- En catalán, la consola también ---
  await admin.goto('/ca/admin/deudas');
  await server(admin.getByRole('heading', { level: 1, name: 'Deutes de les entitats' })).toBeVisible();
  await expectNoMissingTranslations(admin);
  expect(errors).toEqual([]);
  expect(adminErrors).toEqual([]);
  await adminContext.close();
});

/** Una campaña de presupuesto de 10 € abierta en la entidad (copia de la semilla): comisión 0,50 € y pasarela 0,50 €, así que al proyecto le quedan 9 €. */
async function openTenEuroCampaign(slug: string, title: string): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'bracketFeeCents', 'maintFeeCents', 'gatewayFeeCents', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt", "bracketFeeCents", "maintFeeCents", "gatewayFeeCents")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 1000, now() + interval '30 days', 50, 0, 50
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, title]
    );
    return Number(rows[0].id);
  });
}

/** Una familia completa la meta de 10 € (cobro confirmado por el aviso firmado de PAYCOMET, como en el pago real). */
async function reachTenEuroGoal(request: APIRequestContext, slug: string, initiativeId: number) {
  const order = `KD${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "Contribution" ("organizationId", "initiativeId", "fiscalYear", "type", "amountCents", "guaranteeContributionCents", "totalChargedCents", "paymentMethod", "paycometOrder", "status", "guestEmail")
       VALUES ((SELECT id FROM "Organization" WHERE slug = $1), $2, EXTRACT(YEAR FROM now())::int, 'DONATION', 1000, 0, 1000, 'BIZUM', $3, 'PENDING', $4)`,
      [slug, initiativeId, order, `familia-${randomUUID().slice(0, 8)}@familias.example`]
    )
  );
  await notify(request, 'PAYMENT', order, 1_000);
}

async function signingEmail(address: string, since: number, title: string): Promise<{ path: string; otp: string }> {
  const text = await emailTo(address, since, (body) => body.includes(`Liberar los fondos de «${title}»`));
  const link = /https?:\/\/\S+\/firmar#t=[A-Za-z0-9_-]+/.exec(text)?.[0];
  const otp = /Tu código de 6 dígitos: (\d{6})/.exec(text)?.[1];
  expect(link, 'enlace de firma').toBeTruthy();
  expect(otp, 'código de firma').toBeTruthy();
  const url = new URL(link!);
  return { path: url.pathname + url.hash, otp: otp! };
}

test('la deuda se descuenta sola de la liquidación de una campaña conseguida: aviso antes de pedirla, firma y lo descontado en el historial; la deuda queda saldada', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  // Titular verificado y con firma única: la liquidación sale con una sola firma.
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2, "signatureMode" = 'SINGLE' WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await adminContext.newPage();
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;

  // --- Una deuda de 5,00 €, en plazo: lo que se reclama a la entidad tras un contracargo ---
  const caseId = await chargebackOfSettledCampaign(request, entity.slug, `Merienda de otoño ${stamp}`, 500);
  await admin.goto('/admin/contracargos');
  const claim = admin.getByTestId(`chargeback-case-${caseId}`);
  await server(claim).toBeVisible();
  await claim.getByTestId(`chargeback-outcome-${caseId}-CLAIMED_FROM_ENTITY`).check();
  await claim.getByTestId(`chargeback-reason-${caseId}`).selectOption('EVENT_NOT_HELD');
  await claim.getByTestId(`chargeback-explanation-${caseId}`).fill(CLAIM);
  await claim.getByTestId(`chargeback-submit-${caseId}`).click();
  await server(admin.getByTestId(`chargeback-result-${caseId}`)).toContainText('Se reclama a la entidad');
  await adminContext.close();
  const debtId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "EntityDebt" WHERE "chargebackCaseId" = $1`, [caseId])).rows[0].id));

  // --- Una campaña de 10 € llega a la meta y quien dirige la cierra para liquidarla ---
  const title = `Toldos del patio ${stamp}`;
  const initiativeId = await openTenEuroCampaign(entity.slug, title);
  await reachTenEuroGoal(request, entity.slug, initiativeId);
  await page.goto(`/panel/${entity.slug}`);
  await server(page.getByTestId(`early-close-${initiativeId}`)).toBeVisible();
  await page.getByTestId(`early-close-${initiativeId}`).click();
  await page.getByTestId(`early-close-yes-${initiativeId}`).click();
  await server(page.getByTestId(`settle-${initiativeId}`)).toBeVisible();

  // --- Liquidaciones lo dice antes de pedirla: de los 9 € del proyecto se descuentan los 5 € de la deuda ---
  await page.goto(`/panel/${entity.slug}/liquidaciones`);
  const card = page.getByTestId(`payout-ready-${initiativeId}`);
  await server(card).toContainText(title);
  await expect(card).toContainText(/Deuda con KORUM\s*5,00\s€/);
  await expect(card).toContainText(/Para el proyecto\s*4,00\s€/);
  const notice = page.getByTestId(`payout-debt-collection-${initiativeId}`);
  await expect(notice).toContainText(/De esta liquidación se descuentan 5,00\s€ de lo que la entidad debe a KORUM \(5,00\s€ en total; vuestra deuda más antigua, que decide cuánto se descuenta, está en plazo\)/);
  await checkPage(page, isMobile);
  // En catalán y en inglés, con su etapa.
  await page.goto(`/ca/panel/${entity.slug}/liquidaciones`);
  await server(page.getByTestId(`payout-debt-collection-${initiativeId}`)).toContainText(/D’aquesta liquidació es descompten 5,00\s€/);
  await expectNoMissingTranslations(page);
  await page.goto(`/en/panel/${entity.slug}/liquidaciones`);
  await server(page.getByTestId(`payout-debt-collection-${initiativeId}`)).toContainText('€5.00 of this payout goes towards what the organisation owes KORUM');
  await expectNoMissingTranslations(page);

  // --- Pedirla con la casilla del destino y firmarla (firma única) ---
  await page.goto(`/panel/${entity.slug}/liquidaciones`);
  const form = page.getByTestId(`payout-form-${initiativeId}`);
  await server(form).toBeVisible();
  await form.getByTestId('payout-purpose-check').check();
  const since = Date.now();
  await form.getByRole('button', { name: /Pedir la liquidación y firmar/ }).click();
  await server(page.getByTestId('approvals-notice')).toContainText('Liquidación pedida');
  const sign = await signingEmail(entity.director, since, title);
  await page.goto(sign.path);
  await server(page.getByTestId('sign-payout-beneficiary')).toContainText(/^Para: .+/);
  await page.getByLabel('Código de 6 dígitos del email').fill(sign.otp);
  await page.getByRole('button', { name: 'Firmar' }).click();
  await server(page.getByRole('heading', { name: '¡Firma completa!' })).toBeVisible();

  // --- El historial: lo enviado a la entidad y lo descontado; la deuda, saldada y fuera de «Lo que debéis a KORUM» ---
  await page.goto(`/panel/${entity.slug}/liquidaciones`);
  const history = page.getByTestId(`payout-history-${initiativeId}`);
  await server(history).toContainText(/4,00\s€/);
  await expect(page.getByTestId(`payout-debt-collected-${initiativeId}`)).toContainText(/Descontado de lo que la entidad debía a KORUM: 5,00\s€/);
  await expect(page.getByTestId(`organization-debt-${debtId}`)).toHaveCount(0);
  await checkPage(page, isMobile);
  const { rows } = await withE2eDb((db) =>
    db.query(
      `SELECT d."outstandingCents" AS outstanding, d."settledAt" IS NOT NULL AS settled, p."debtCollectedCents" AS collected, p."netPaidCents" AS net
       FROM "EntityDebt" d JOIN "EscrowPayout" p ON p."initiativeId" = $2 WHERE d.id = $1`,
      [debtId, initiativeId]
    )
  );
  expect(rows[0]).toEqual({ outstanding: 0, settled: true, collected: 500, net: 400 });
  expect(errors).toEqual([]);
});

test('los umbrales de las deudas en el motor de reglas: lo imposible no se guarda; guardarlos los deja en la auditoría', async ({ page, isMobile }) => {
  // Solo en escritorio: cambia valores globales que la otra ejecución leería a la vez.
  test.skip(isMobile, 'Cambia un valor compartido: una sola ejecución.');
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  try {
    await page.goto('/admin/reglas#deudas');
    const block = page.getByTestId('debt-rules');
    await server(block).toBeVisible();
    await expect(block.getByTestId('debt-rules-status')).toContainText('Plazo de 30 días desde el aviso; pasados 60 días se cobra entera.');
    // El cobro entero el mismo día que el plazo no se guarda (por encima del suelo de 30 días, decisión 209).
    await block.getByTestId('debt-rules-fullCollectionDays').fill('30');
    await block.getByTestId('debt-rules-save').click();
    await expect(block.getByTestId('debt-rules-fullCollectionDays')).toHaveAttribute('aria-invalid', 'true');
    await expect(block.getByText('El cobro entero tiene que llegar después del plazo para pagar.')).toBeVisible();
    await expect(block.getByTestId('debt-rules-fullCollectionDays')).toBeFocused();
    await block.getByTestId('debt-rules-fullCollectionDays').fill('75');
    // Endurecer alguno avisa a las entidades que siguen los generales y pide el motivo (decisión 210).
    await block.getByTestId('debt-rules-termDays').fill('20');
    await expect(block.getByTestId('debt-rules-notice')).toContainText('Un umbral queda más exigente');
    await block.getByTestId('debt-rules-save').click();
    await expect(block.getByTestId('debt-rules-explanation')).toHaveAttribute('aria-invalid', 'true');
    await expect(block.getByTestId('debt-rules-explanation-error')).toContainText('Escribe el motivo');
    await expect(block.getByTestId('debt-rules-explanation')).toBeFocused();
    await block.getByTestId('debt-rules-termDays').fill('30');
    await expect(block.getByTestId('debt-rules-notice')).toContainText('Ningún umbral queda más exigente');
    await block.getByTestId('debt-rules-inTermBps').fill('20');
    await block.getByTestId('debt-rules-save').click();
    await server(block.getByTestId('debt-rules-status')).toContainText('pasados 75 días se cobra entera');
    await expect(block.getByTestId('debt-rules-status')).toContainText(/20\s%/);
    await expect(block.getByTestId('debt-rules-status')).toBeFocused();
    const audit = await withE2eDb((db) => db.query(`SELECT 1 FROM "AuditLog" WHERE "action" = 'rules.debt_rules_updated' AND "occurredAt" > now() - interval '5 minutes'`));
    expect(audit.rowCount).toBeGreaterThanOrEqual(1);
    await expectNoSeriousA11yViolations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
  } finally {
    await withE2eDb((db) => db.query(`UPDATE "GlobalConfig" SET "debtTermDays" = 30, "debtFullCollectionDays" = 60, "debtSmallCents" = 10000, "debtInTermBps" = 2500, "debtOverdueBps" = 5000 WHERE id = 'GLOBAL'`));
  }
});

/** Desde el formulario de pago de Liquidaciones, paga con el simulador de PAYCOMET y vuelve a la pantalla del resultado. Devuelve el pedido `KE`. */
async function payFromPanel(page: Page, isMobile: boolean): Promise<string> {
  await page.getByTestId('debt-pay-submit').click();
  await server(page).toHaveURL(/\/liquidaciones\/pago-deuda\/simulador\?pedido=KE[0-9A-F]{16}$/);
  const order = new URL(page.url()).searchParams.get('pedido')!;
  await server(page.getByTestId('debt-simulator')).toBeVisible();
  await checkPage(page, isMobile);
  await page.getByRole('button', { name: 'Confirmar el pago' }).click();
  await server(page).toHaveURL(new RegExp(`/liquidaciones/pago-deuda\\?pedido=${order}$`));
  await server(page.getByTestId('debt-result-COMPLETED')).toContainText('ya se ha descontado de lo que debéis');
  await expect(page.getByRole('heading', { level: 1, name: 'Pago recibido' })).toBeVisible();
  return order;
}

test('pagar la deuda desde el panel: una parte con tarjeta (mínimo 5 €), justificante, pedir un acuerdo, «descontad toda la deuda» y el resto con Bizum, que la salda', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await adminContext.newPage();
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));

  // --- Una deuda de 25,00 €: lo que se reclama a la entidad tras un contracargo (no lleva IVA) ---
  const caseId = await chargebackOfSettledCampaign(request, entity.slug, `Excursión al museo ${testInfo.project.name} ${Date.now().toString(36)}`);
  await admin.goto('/admin/contracargos');
  const claim = admin.getByTestId(`chargeback-case-${caseId}`);
  await server(claim).toBeVisible();
  await claim.getByTestId(`chargeback-outcome-${caseId}-CLAIMED_FROM_ENTITY`).check();
  await claim.getByTestId(`chargeback-reason-${caseId}`).selectOption('EVENT_NOT_HELD');
  await claim.getByTestId(`chargeback-explanation-${caseId}`).fill(CLAIM);
  await claim.getByTestId(`chargeback-submit-${caseId}`).click();
  await server(admin.getByTestId(`chargeback-result-${caseId}`)).toContainText('Se reclama a la entidad');
  await adminContext.close();
  const debtId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "EntityDebt" WHERE "chargebackCaseId" = $1`, [caseId])).rows[0].id));
  const reference = `DE-${debtId}`;

  // --- Liquidaciones: el formulario dice qué se paga, que no lleva IVA y lo que quedará ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#deudas`);
  const form = page.getByTestId('debt-payment-form');
  await server(form).toBeVisible();
  await expect(form).toContainText(`Pagáis la deuda ${reference}`);
  await expect(form.getByTestId('debt-pay-amount')).toHaveValue('25,00');
  await expect(form.getByTestId('debt-pay-vat')).toContainText('Lo reclamado tras un contracargo no lleva IVA');
  await expect(form.getByTestId('debt-pay-settles')).toContainText(/Con 25,00\s€ quedan saldadas todas vuestras deudas con KORUM/);
  await expect(page.getByTestId('debt-full-deduction-state')).toContainText('Cada liquidación descuenta solo la parte de su etapa.');
  // Menos de 5 € no se puede pagar mientras se deba más: el error se anuncia junto al campo.
  await form.getByTestId('debt-pay-amount').fill('3');
  await form.getByTestId('debt-pay-submit').click();
  await expect(form.getByText(/Escribid un importe de al menos 5,00\s€/)).toBeVisible();
  await expect(form.getByTestId('debt-pay-amount')).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByTestId('debt-pay-amount')).toBeFocused();
  await form.getByTestId('debt-pay-amount').fill('10');
  await expect(form.getByTestId('debt-pay-settles')).toContainText(/Pagáis 10,00\s€ y seguiréis debiendo 15,00\s€/);
  await expect(form.getByTestId('debt-pay-submit')).toHaveText(/Pagar 10,00\s€ con tarjeta/);
  await checkPage(page, isMobile);

  // --- Paga 10 € con tarjeta en el simulador de PAYCOMET: el aviso firmado baja la deuda y la pantalla lo dice ---
  const since = Date.now();
  const firstOrder = await payFromPanel(page, isMobile);
  await expect(page.getByTestId('debt-result-applied')).toContainText(/10,00\s€/);
  await expect(page.getByTestId('debt-result-outstanding')).toContainText(/15,00\s€/);
  await expect(page.getByTestId('debt-result-excess')).toHaveCount(0);
  await checkPage(page, isMobile);
  await page.getByTestId('debt-result-back').click();
  await server(page.getByTestId('organization-debts-total')).toContainText(/15,00\s€/);
  const firstPaymentId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "EntityDebtPayment" WHERE "paycometOrder" = $1`, [firstOrder])).rows[0].id));
  await expect(page.getByTestId(`debt-payment-${firstPaymentId}`)).toContainText(firstOrder);

  // --- El justificante llega a quien firma: lo pagado, el pedido y lo que queda; no es una factura ---
  await runOutbox(request);
  const receipt = await emailTo(entity.director, since, (text) => text.includes(firstOrder) && text.includes('Hemos recibido vuestro pago'));
  expect(receipt).toMatch(/Hemos recibido vuestro pago de 10,00\s€ con tarjeta/);
  expect(receipt).toMatch(/Os quedan 15,00\s€ por pagar/);
  expect(receipt).toContain('Este justificante no es una factura');

  // --- Pedir un acuerdo: el buzón prioritario se abre con el tema y el asunto de esta deuda ---
  await page.getByTestId(`organization-debt-agreement-${debtId}`).click();
  await server(page.getByTestId('support-agreement-hint')).toContainText(reference);
  const support = page.getByTestId('support-korum-form');
  await expect(support.getByLabel('Sobre qué escribís')).toHaveValue('DEBT_AGREEMENT');
  await expect(support.getByLabel('Asunto')).toHaveValue(`Acuerdo para pagar la deuda ${reference}`);
  await checkPage(page, isMobile);

  // --- «Descontad toda la deuda»: se pide con un clic y queda guardado ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#deudas`);
  await server(page.getByTestId('debt-full-deduction-toggle')).toHaveText('Descontad toda la deuda');
  await page.getByTestId('debt-full-deduction-toggle').click();
  await server(page.getByTestId('debt-full-deduction-state')).toContainText('Habéis pedido que cada liquidación descuente toda la deuda.');
  expect((await withE2eDb((db) => db.query(`SELECT "debtFullDeductionAt" IS NOT NULL AS "on" FROM "Organization" WHERE slug = $1`, [entity.slug]))).rows[0].on).toBe(true);

  // --- La deuda vence sin pagarse y KORUM suspende la entidad por ella (se simula en la base: el plazo no se puede adelantar) ---
  await withE2eDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    await db.query(`UPDATE "EntityDebt" SET "noticeAt" = now() - interval '40 days', "dueAt" = now() - interval '10 days', "originalDueAt" = now() - interval '10 days', "originalFullCollectionAt" = now() + interval '20 days' WHERE id = $1`, [debtId]);
    await db.query('COMMIT');
    await db.query(
      `INSERT INTO "OrganizationSuspension" ("organizationId", "reason", "facts", "hidesPublic", "createdById") SELECT id, 'OVERDUE_DEBT'::"SuspensionReason", $2, false, 'e2e-superadmin' FROM "Organization" WHERE slug = $1`,
      [entity.slug, `La deuda ${reference} venció hace 10 días sin pagarse.`]
    );
  });
  // El aviso de la suspensión ofrece pagarla desde Liquidaciones y dice que se levanta sola; el formulario sigue ahí, porque pagar no se bloquea.
  await page.reload();
  const suspended = page.getByTestId('suspension-debt');
  await server(suspended).toContainText('la suspensión se levanta sola');
  await expect(page.getByTestId('suspension-debt-link')).toHaveAttribute('href', `/panel/${entity.slug}/liquidaciones#deudas`);
  await expect(page.getByTestId('organization-debts-blocked')).toBeVisible();
  await checkPage(page, isMobile);

  // --- El resto, 15 € con Bizum, también suspendida: la deuda queda saldada, «descontad toda la deuda» se quita sola y la suspensión se levanta sola ---
  await expect(form.getByTestId('debt-pay-amount')).toHaveValue('15,00');
  await form.getByTestId('debt-pay-method-BIZUM').check();
  await expect(form.getByTestId('debt-pay-submit')).toHaveText(/Pagar 15,00\s€ con Bizum/);
  await payFromPanel(page, isMobile);
  await expect(page.getByTestId('debt-result-outstanding')).toContainText(/0,00\s€/);
  await page.getByTestId('debt-result-back').click();
  await server(page.getByTestId('organization-debts-none')).toBeVisible();
  await expect(page.getByTestId('debt-payment-form')).toHaveCount(0);
  await expect(page.getByTestId('debt-full-deduction')).toHaveCount(0);
  await expect(page.getByTestId('suspension-banner')).toHaveCount(0);
  await checkPage(page, isMobile);
  const { rows } = await withE2eDb((db) =>
    db.query(
      `SELECT d."settledAt" IS NOT NULL AS settled, o."debtFullDeductionAt" IS NULL AS cleared, s."liftedByDebtPayment" AS lifted
       FROM "EntityDebt" d JOIN "Organization" o ON o.id = d."organizationId" JOIN "OrganizationSuspension" s ON s."organizationId" = o.id WHERE d.id = $1`,
      [debtId]
    )
  );
  expect(rows[0]).toEqual({ settled: true, cleared: true, lifted: true });
  // Quien firma recibe que la suspensión se ha levantado sola, sin que lo decida nadie.
  await runOutbox(request);
  const lifted = await emailTo(entity.director, since, (text) => text.includes('se ha levantado sola'));
  expect(lifted).toContain('ya no tenéis ninguna deuda vencida con KORUM sin pagar');
  expect(errors).toEqual([]);
});
