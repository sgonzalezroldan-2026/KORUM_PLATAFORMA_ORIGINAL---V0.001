import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { emailTo, holdingChargeClosings, uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.19a2 · Entrega automática (QA-PAY22), como personas reales con cobros simulados. Una familia completa la meta de una campaña y quien dirige la
 * cierra y pide su liquidación, pero nadie termina de firmarla: el panel dice qué día se entregará sola. Llegado el día 85 de su cobro, la tarea diaria entrega
 * todo a la cuenta verificada de la entidad, sin firmas: la campaña queda cerrada, el historial la marca como «Entrega automática», el aviso llega a quien
 * firma y al email general, y el Registro de actividad lo anota. Después, lo mismo con el Fondo de actividades: el dinero de un comercio que quedó sin
 * campaña se entrega solo y su justificante en PDF lo dice. Catalán, axe, 430 px, sin errores de consola.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const EMAIL_LABEL = '📧 Tu email para enviarte al instante tu recibo o tus entradas QR';

test.describe.configure({ timeout: 420_000 });

/** Copia una campaña de presupuesto de la semilla (Cervantes) a la entidad de la prueba, abierta y sin nada recaudado: meta de 10 €, comisión 0,50 € y pasarela 0,50 €. */
async function openCampaign(slug: string, title: string): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'bracketFeeCents', 'maintFeeCents', 'gatewayFeeCents', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const quoted = copy.map((name) => `"${name}"`).join(', ');
    const fromSource = copy.map((name) => `i."${name}"`).join(', ');
    const walletId = `WLT-ESC-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${quoted}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt", "bracketFeeCents", "maintFeeCents", "gatewayFeeCents")
       SELECT ${fromSource}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 1000, now() + interval '30 days', 50, 0, 50
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [walletId, slug, title]
    );
    return Number(rows[0].id);
  });
}

/**
 * Pasa una tarea como lo haría el cron (con su secreto), en una ejecución propia: la del hueco actual puede haberla gastado otra prueba. `SPLIT_WINDOW_GUARD`
 * espera a que ninguna otra prueba esté mirando una venta antes de que esa tarea la cierre (`holdingChargeClosings`, Sprint 5.20b2).
 */
async function runCron(request: APIRequestContext, type: 'SPLIT_WINDOW_GUARD' | 'CREDIT_POOL_EXPIRY' | 'MASS_REFUND' | 'OUTBOX_DISPATCH', slug: string) {
  const run = async () => {
    await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, $2::"JobType", '{}', now(), now())`, [`${type}:e2e-${randomUUID()}`, type]));
    const response = await request.get(`/api/cron/${slug}`, { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
    expect(response.status()).toBe(200);
  };
  await (type === 'SPLIT_WINDOW_GUARD' ? holdingChargeClosings(run) : run());
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

test.describe('Sprint 5.19a2 · entrega automática de lo que nadie ha liquidado', () => {
  test('campaña conseguida sin liquidar → el panel avisa del día → día 85: entrega sola, cerrada y marcada → y lo mismo con el Fondo de actividades', async ({ page, browser, request, isMobile }, testInfo) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    const generalEmail = uniqueEmail('secretaria');
    await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2, "generalEmail" = $3 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`, generalEmail]));
    const title = `Sombra para el patio ${testInfo.project.name} ${Date.now().toString(36)}`;
    const initiativeId = await openCampaign(entity.slug, title);

    // --- Una familia completa la meta (10 €) y quien dirige cierra la campaña para liquidarla ---
    const familyContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const family = await familyContext.newPage();
    const familyErrors = trackConsoleErrors(family);
    await family.goto(`/${entity.slug}/iniciativas/${initiativeId}`);
    await family.locator('#fview-detail a[href$="/aportar"]:not([data-testid="detail-cta-sticky"])').click();
    const modal = family.locator('#checkout-modal');
    await expect(modal).toBeVisible(NAVIGATION);
    await modal.getByText('10,00 €', { exact: true }).click();
    await modal.getByLabel(EMAIL_LABEL).fill(uniqueEmail('familia'));
    await modal.getByTestId('payment-terms-check').check();
    await modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await expect(family).toHaveURL(/\/aportar\/simulador\?pedido=KD/, NAVIGATION);
    await family.getByRole('button', { name: 'Confirmar el pago' }).click();
    await expect(family).toHaveURL(/\/aportar\/resultado\?pedido=/, NAVIGATION);
    await page.goto(`/panel/${entity.slug}`);
    await page.getByTestId(`early-close-${initiativeId}`).click();
    await page.getByTestId(`early-close-yes-${initiativeId}`).click();
    await server(page.getByTestId(`settle-${initiativeId}`)).toBeVisible();

    // --- Liquidaciones dice qué día se entregará sola si nadie la liquida; quien dirige la pide, pero no se termina de firmar ---
    await page.goto(`/panel/${entity.slug}/liquidaciones`);
    const card = page.getByTestId(`payout-ready-${initiativeId}`);
    await server(card).toContainText(title);
    await expect(page.getByTestId(`payout-auto-delivery-${initiativeId}`)).toContainText(/Si nadie la liquida antes, a partir del .+ la plataforma entregará todo el dinero, de forma automática y sin firmas, a la cuenta verificada de la entidad\./);
    const form = page.getByTestId(`payout-form-${initiativeId}`);
    await form.getByTestId('payout-purpose-check').check();
    await form.getByRole('button', { name: /Pedir la liquidación y firmar/ }).click();
    await server(page.getByTestId(`payout-pending-${initiativeId}`)).toContainText('Doble firma: 0 de 2');
    await checkPage(page, isMobile);

    // --- Pasan los días: el cobro llega a su día 85 (quedan cinco para que venza el plazo de PAYCOMET) ---
    await withE2eDb((db) => db.query(`UPDATE "Contribution" SET "createdAt" = now() - interval '86 days' WHERE "initiativeId" = $1`, [initiativeId]));
    await page.reload();
    await server(page.getByTestId(`payout-auto-delivery-${initiativeId}`)).toContainText('A esta campaña ya le toca la entrega automática');

    // --- La tarea diaria la entrega: sin firmas, todo a la cuenta de la entidad, y la campaña se cierra ---
    const since = Date.now();
    await runCron(request, 'SPLIT_WINDOW_GUARD', 'split-window-guard');
    await runCron(request, 'OUTBOX_DISPATCH', 'outbox-dispatch');
    await page.reload();
    const history = page.getByTestId(`payout-history-${initiativeId}`);
    await server(history).toContainText(title);
    await expect(page.getByTestId(`payout-automatic-${initiativeId}`)).toHaveText('Entrega automática');
    await expect(history).toContainText('Enviada');
    await expect(history).toContainText(/9,00\s€/);
    await expect(history).toContainText('La entregó la plataforma, sin firmas, porque nadie la había liquidado y ya había llegado su día de entrega automática');
    await expect(page.getByTestId(`payout-ready-${initiativeId}`)).toHaveCount(0);
    await expect(page.getByTestId(`payout-pending-${initiativeId}`)).toHaveCount(0);
    await checkPage(page, isMobile);
    await withE2eDb(async (db) => {
      const { rows } = await db.query<{ status: string; payout: string; auto: boolean; requested: boolean; confirmed: boolean; net: number }>(
        `SELECT i."status"::text AS status, p."status"::text AS payout, p."autoDeliveredAt" IS NOT NULL AS auto, p."requestedById" IS NOT NULL AS requested, p."purposeConfirmedAt" IS NOT NULL AS confirmed, p."netPaidCents" AS net
           FROM "Initiative" i JOIN "EscrowPayout" p ON p."initiativeId" = i.id WHERE i.id = $1`,
        [initiativeId]
      );
      expect(rows[0]).toEqual({ status: 'CLOSED', payout: 'EXECUTED', auto: true, requested: false, confirmed: false, net: 900 });
    });

    // --- El aviso llega a quien firma (con el paso siguiente) y al email general de la entidad (sin botón de entrar) ---
    const notice = await emailTo(entity.director, since, (text) => text.includes('Entrega automática en marcha'));
    expect(notice).toContain(title);
    expect(notice).toMatch(/LQ-\d+/);
    expect(notice).toContain('No tenéis que firmar nada ni adjuntar ningún justificante');
    expect(notice).toContain('sus enlaces han dejado de valer');
    expect(notice).toContain(`/panel/${entity.slug}/logros`);
    const general = await emailTo(generalEmail, since, (text) => text.includes('Entrega automática en marcha'));
    expect(general).toContain('este es el email general de la entidad');
    expect(general).not.toContain(`/panel/${entity.slug}`);

    // --- El Registro de actividad lo anota, en lenguaje llano ---
    await page.goto(`/panel/${entity.slug}/auditoria`);
    await server(page.locator('[data-action="payout.auto_delivered"]')).toContainText('Entrega automática de una campaña: la plataforma entregó su dinero sin firmas');
    await checkPage(page, isMobile);

    // --- Fondo de actividades: un comercio dona a otra campaña, que fracasa; su dinero espera en la bolsa y pasa al Fondo ---
    const origin = await openCampaign(entity.slug, `Toldos nuevos ${Date.now().toString(36)}`);
    const shopContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const shop = await shopContext.newPage();
    const shopErrors = trackConsoleErrors(shop);
    const shopName = `Papelería Nube ${testInfo.project.name} ${Date.now().toString(36)}`;
    await shop.goto(`/${entity.slug}/comercios`);
    await shop.getByTestId('sponsor-campaign-cta').first().click();
    await expect(shop).toHaveURL(/\/iniciativas\/\d+\/aportar\?modo=comercio$/, NAVIGATION);
    const shopModal = shop.locator('#checkout-modal');
    await expect(shopModal).toBeVisible(NAVIGATION);
    await shopModal.getByLabel('Nombre comercial').fill(shopName);
    await shopModal.getByLabel('CIF o NIF de facturación').fill('B-12345674');
    await shopModal.getByLabel('Persona de contacto').fill('Iván Sanz');
    await shopModal.getByLabel('Teléfono').fill('600 44 55 66');
    await shopModal.getByLabel('Email para enviarte tus documentos').fill(uniqueEmail('nube'));
    await shopModal.getByLabel('Dirección del comercio').fill('Calle Mayor 12, 28013 Madrid');
    await shopModal.getByRole('group', { name: '1. Elige el importe de tu donación' }).locator('label').first().click();
    await shopModal.locator('#chk-form-comercio').getByTestId('payment-terms-check').check();
    await shopModal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await expect(shop).toHaveURL(/\/aportar\/simulador\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
    await shop.getByRole('button', { name: 'Confirmar el pago' }).click();
    await expect(shop).toHaveURL(/\/aportar\/resultado\?pedido=KS/, NAVIGATION);
    await expect.poll(async () => (await withE2eDb((db) => db.query<{ status: string }>(`SELECT status FROM "Sponsor" WHERE name = $1`, [shopName]))).rows[0]?.status, { timeout: 15_000 }).toBe('APPROVED');
    await withE2eDb((db) => db.query(`UPDATE "Initiative" SET status = 'REFUNDING' WHERE id = $1`, [origin]));
    await runCron(request, 'MASS_REFUND', 'mass-refund');
    await withE2eDb((db) => db.query(`UPDATE "Sponsor" SET "creditPoolAt" = now() - interval '61 days' WHERE name = $1 AND status = 'CREDIT_POOL'`, [shopName]));
    await runCron(request, 'CREDIT_POOL_EXPIRY', 'credit-pool-expiry');

    // --- El Fondo dice qué día se entregará solo; nadie lo liquida y su cobro llega al día 85 ---
    await page.goto(`/panel/${entity.slug}/fondo`);
    const summary = page.getByTestId('fund-summary');
    await server(summary).toContainText(/100,00\s€/);
    await expect(page.getByTestId('fund-auto-delivery')).toContainText(/Si nadie lo liquida antes, a partir del .+ la plataforma entregará todo lo disponible, de forma automática y sin firmas/);
    await checkPage(page, isMobile);
    await withE2eDb((db) => db.query(`UPDATE "Contribution" c SET "createdAt" = now() - interval '86 days' FROM "Sponsor" s WHERE s.id = c."sponsorId" AND s.name = $1`, [shopName]));
    const fundSince = Date.now();
    await runCron(request, 'CREDIT_POOL_EXPIRY', 'credit-pool-expiry');
    await runCron(request, 'OUTBOX_DISPATCH', 'outbox-dispatch');

    // --- Historial del Fondo: enviada, marcada como entrega automática, sin destino escrito, con su justificante en PDF ---
    await page.reload();
    const fundHistory = page.getByTestId('fund-history');
    await server(fundHistory).toContainText('Enviada a vuestra cuenta');
    await expect(fundHistory.locator('[data-testid^="fund-automatic-"]')).toHaveText('Entrega automática');
    await expect(fundHistory).toContainText('sin firmas ni destino escrito');
    await expect(fundHistory).not.toContainText('Firmada');
    await expect(page.getByTestId('fund-summary')).toContainText(/0,00\s€/);
    await expect(page.getByTestId('fund-auto-delivery')).toHaveCount(0);
    const download = page.waitForEvent('download');
    await page.getByTestId('fund-receipt').click();
    expect((await download).suggestedFilename()).toMatch(/^justificante-fondo-FA-\d+\.pdf$/);
    await checkPage(page, isMobile);
    const fundNotice = await emailTo(entity.director, fundSince, (text) => text.includes('Entrega automática en marcha') && text.includes('Fondo de actividades'));
    expect(fundNotice).toMatch(/FA-\d+/);
    expect(await emailTo(generalEmail, fundSince, (text) => text.includes('Fondo de actividades') && text.includes('email general de la entidad'))).toMatch(/FA-\d+/);
    // Nada vuelve al comercio: su pago sigue completado.
    const { rows } = await withE2eDb((db) => db.query(`SELECT c.status, c."refundedCents" FROM "Contribution" c JOIN "Sponsor" s ON s.id = c."sponsorId" WHERE s.name = $1`, [shopName]));
    expect(rows[0]).toMatchObject({ status: 'COMPLETED', refundedCents: 0 });

    // --- Las mismas pantallas en catalán y en inglés ---
    await page.goto(`/ca/panel/${entity.slug}/fondo`);
    await server(page.getByTestId('fund-history').locator('[data-testid^="fund-automatic-"]')).toHaveText('Lliurament automàtic');
    await checkPage(page, isMobile);
    await page.goto(`/en/panel/${entity.slug}/liquidaciones`);
    await server(page.getByTestId(`payout-automatic-${initiativeId}`)).toHaveText('Automatic delivery');
    await checkPage(page, isMobile);

    expect(errors).toEqual([]);
    expect(familyErrors).toEqual([]);
    expect(shopErrors).toEqual([]);
    await familyContext.close();
    await shopContext.close();
  });
});
