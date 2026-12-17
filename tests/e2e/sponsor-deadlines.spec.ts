import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { signSponsorLink } from '@/core/sponsors/sponsor-renewal-token';
import { emailTo, uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, openRunning } from './panel-support';

/**
 * Sprint 5.16c · Comercios en publicidad: plazos, factura de la entidad, renovación y bajas (QA-COM13 y QA-COM14), como personas reales con cobros simulados.
 *
 * - Un comercio paga; recibe «pago recibido» con los 14 días; la bandeja dice hasta cuándo se decide y que, si no, quedará admitido. Pasado el plazo, la tarea lo
 *   admite; la entidad sube su factura en PDF y el comercio la ve en sus documentos.
 * - La renovación propone la categoría actual y deja corregir los datos; el email lleva su baja; una renovación pagada dos veces se recupera con el botón; darse de
 *   baja detiene los emails y el panel lo dice.
 *
 * El reloj no se adelanta: es la fila del comercio la que se mueve en el tiempo, para no tocar los datos de las demás pruebas.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const PDF = { name: 'factura.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% factura de la entidad\n%%EOF\n') };

test.describe.configure({ timeout: 360_000 });

/** Copia una campaña de presupuesto de la semilla (Cervantes) a la entidad de la prueba, abierta y sin nada recaudado. */
async function openCampaign(slug: string, title: string): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const quoted = copy.map((name) => `"${name}"`).join(', ');
    const fromSource = copy.map((name) => `i."${name}"`).join(', ');
    const walletId = `WLT-ESC-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${quoted}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${fromSource}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 400000, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [walletId, slug, title]
    );
    return Number(rows[0].id);
  });
}

/** Un comercio paga su patrocinio de Bronce (100,00 € + 21,00 € de IVA de la entidad + 15,00 € de gestión + 3,15 € de su IVA) desde la página de comercios. */
async function sponsor(page: Page, slug: string, name: string, email: string) {
  await page.goto(`/${slug}/comercios`);
  await page.getByTestId('sponsor-campaign-cta').first().click();
  await expect(page).toHaveURL(/\/iniciativas\/\d+\/aportar\?modo=comercio$/, NAVIGATION);
  const modal = page.locator('#checkout-modal');
  await expect(modal).toBeVisible(NAVIGATION);
  await modal.getByLabel('Nombre comercial').fill(name);
  await modal.getByLabel('CIF o NIF de facturación').fill('B-12345674');
  await modal.getByLabel('Persona de contacto').fill('Rosa Gil');
  await modal.getByLabel('Teléfono').fill('600 11 22 33');
  await modal.getByLabel('Email para la factura y para pedirte el logotipo').fill(email);
  await modal.getByLabel('Dirección del comercio').fill('Calle Mayor 12, 28013 Madrid');
  await modal.locator('label').filter({ hasText: 'Bronce' }).click();
  // La renovación anual sale desmarcada (Sprint 5.24a): quien la quiere la marca.
  const renewal = modal.getByLabel(/Renovación anual/);
  await expect(renewal).not.toBeChecked();
  await renewal.check();
  await modal.locator('#chk-form-comercio').getByTestId('payment-terms-check').check();
  await modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
  await expect(page).toHaveURL(/\/aportar\/simulador\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
  await page.getByRole('button', { name: 'Confirmar el pago' }).click();
  await expect(page).toHaveURL(/\/aportar\/resultado\?pedido=KS/, NAVIGATION);
}

/** Pasa una tarea como lo haría el cron (con su secreto), en una ejecución propia. */
async function runCron(request: APIRequestContext, type: 'CREDIT_POOL_EXPIRY' | 'OUTBOX_DISPATCH', slug: string) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, $2::"JobType", '{}', now(), now())`, [`${type}:e2e-${randomUUID()}`, type]));
  const response = await request.get(`/api/cron/${slug}`, { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

async function advertisingEntity(page: Page, isMobile: boolean) {
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "sponsorMode" = 'ADVERTISING', "sponsorVatDeclaredAt" = now() WHERE slug = $1`, [entity.slug]));
  await openCampaign(entity.slug, 'Toldos para el patio');
  return entity;
}

test.describe('Sprint 5.16c · plazos de los comercios en publicidad', () => {
  test('QA-COM13 · 14 días para decidir, admitido sin decisión y factura de la entidad', async ({ page, browser, request, isMobile }, testInfo) => {
    const errors = trackConsoleErrors(page);
    const entity = await advertisingEntity(page, isMobile);
    const shopContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const shop = await shopContext.newPage();
    const shopErrors = trackConsoleErrors(shop);
    const name = `Ferretería Sol ${testInfo.project.name} ${Date.now().toString(36)}`;
    const email = uniqueEmail('sol');
    const since = Date.now();
    await sponsor(shop, entity.slug, name, email);
    const received = await emailTo(email, since, (text) => text.includes('Tu pago ha llegado'));
    expect(received).toContain('quedas admitido');

    await page.goto(`/panel/${entity.slug}/aprobaciones`);
    await openRunning(page);
    const card = page.getByTestId('moderation-sponsor').filter({ hasText: name });
    await server(card.getByTestId('sponsor-decision-deadline')).toContainText('Si no decidís, quedará admitido.');
    if (isMobile) await expectMobileStackIsOneColumn(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);

    // Pasa el plazo sin decisión y corre la tarea diaria: queda admitido, con su factura pendiente.
    await withE2eDb((db) => db.query(`UPDATE "Sponsor" SET "decisionDeadlineAt" = now() - interval '1 minute' WHERE name = $1`, [name]));
    await runCron(request, 'CREDIT_POOL_EXPIRY', 'credit-pool-expiry');
    await expect(async () => {
      await page.reload();
      await expect(card.getByTestId('sponsor-admitted-tacitly')).toBeVisible({ timeout: 4_000 });
    }).toPass({ timeout: 60_000 });
    const invoice = card.getByTestId('sponsor-entity-invoice');
    await expect(invoice).toHaveAttribute('data-state', 'pending');
    await expect(invoice).toContainText('21,00');
    await invoice.getByLabel(/Factura de .+ \(PDF\)/).setInputFiles(PDF);
    await invoice.getByRole('button', { name: /Subir la factura/ }).click();
    // La tarjeta sale de «Te toca a ti»: la confirmación se anuncia arriba de los comercios, donde sigue a la vista (Sprint 5.25b).
    await server(page.getByTestId('approvals-notice').filter({ hasText: `Factura subida: se la hemos enviado a ${name}.` })).toBeFocused();
    await server(page.getByTestId('moderation-sponsor').filter({ hasText: name }).getByTestId('sponsor-entity-invoice')).toHaveAttribute('data-state', 'uploaded');
    await expectNoMissingTranslations(page);
    await expectNoSeriousA11yViolations(page);

    // El comercio recibe su factura y la tiene en sus documentos.
    await runCron(request, 'OUTBOX_DISPATCH', 'outbox-dispatch');
    const sent = await emailTo(email, since, (text) => text.includes('Tu factura del patrocinio'));
    const link = /https?:\/\/[^\s]+(\/[^\s/]+\/comercios\/documentos\/factura-entidad\?pedido=KS[0-9A-F]{16}&sig=[0-9a-f]{64})/.exec(sent);
    expect(link, 'enlace a la factura de la entidad').not.toBeNull();
    await shop.goto(link![1]!);
    await expect(shop.getByRole('heading', { level: 1 })).toHaveText('Factura de la entidad', NAVIGATION);
    await expect(shop.getByTestId('entity-invoice-download')).toHaveAttribute('href', /^\/api\/comercios\/factura-entidad\?pedido=KS/);
    await expectNoHorizontalOverflow(shop);
    await expectNoSeriousA11yViolations(shop);
    expect(errors).toEqual([]);
    expect(shopErrors).toEqual([]);
    await shopContext.close();
  });

  test('QA-COM14 · renovación con la categoría actual y los datos, pago doble recuperado y baja de los emails', async ({ page, browser, isMobile }, testInfo) => {
    const errors = trackConsoleErrors(page);
    const entity = await advertisingEntity(page, isMobile);
    // Con «lo elegimos nosotros», la renovación espera en la bolsa del comercio hasta que la entidad elija campaña.
    await withE2eDb((db) => db.query(`UPDATE "Organization" SET "sponsorRenewalRule" = 'MANUAL' WHERE slug = $1`, [entity.slug]));
    const shopContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const shop = await shopContext.newPage();
    const shopErrors = trackConsoleErrors(shop);
    const name = `Librería Faro ${testInfo.project.name} ${Date.now().toString(36)}`;
    const email = uniqueEmail('faro');
    const since = Date.now();
    await sponsor(shop, entity.slug, name, email);
    await page.goto(`/panel/${entity.slug}/aprobaciones`);
    await openRunning(page);
    const card = page.getByTestId('moderation-sponsor').filter({ hasText: name });
    await card.getByRole('button', { name: /Aprobar comercio/ }).click();
    await server(page.locator('#comercios').getByTestId('approvals-notice')).toContainText(`${name} ya es comercio amigo`);

    // Dentro del plazo de la renovación, la entidad le envía el enlace; el email lleva la baja.
    await withE2eDb((db) => db.query(`UPDATE "Sponsor" SET "expiresAt" = now() + interval '10 days' WHERE name = $1`, [name]));
    await page.reload();
    await card.getByText('Ficha / Renovar').click();
    await card.getByRole('button', { name: /Enviarle el enlace de renovación/ }).click();
    const linkEmail = await emailTo(email, since, (text) => text.includes('caduca el'));
    const renewal = /https?:\/\/[^\s]+(\/[^\s/]+\/comercios\/renovar\?r=[0-9]+\.[0-9]+\.[0-9a-f]{64})/.exec(linkEmail);
    const optOut = /https?:\/\/[^\s]+(\/[^\s/]+\/comercios\/baja\?b=[0-9]+\.[0-9a-f]{64})/.exec(linkEmail);
    expect(renewal, 'enlace de renovación').not.toBeNull();
    expect(optOut, 'enlace de baja').not.toBeNull();
    expect(linkEmail).toContain('No quiero recibir más emails de renovación');

    // La renovación propone Bronce (su categoría) y deja subir a Plata y corregir los datos.
    await shop.goto(renewal![1]!);
    await expect(shop.getByRole('heading', { level: 1 })).toContainText(name, NAVIGATION);
    const form = shop.getByTestId('sponsor-renewal-form');
    await expect(form.getByRole('radio', { name: /Bronce/ })).toBeChecked();
    await expect(shop.getByTestId('renewal-breakdown')).toContainText('139,15');
    await form.locator('label').filter({ hasText: 'Plata' }).click();
    await expect(shop.getByTestId('renewal-breakdown')).toContainText('347,88');
    const details = shop.getByTestId('renewal-details');
    await expect(details.getByLabel('Persona de contacto')).toHaveValue('Rosa Gil');
    await expect(details).toContainText('termina en');
    await details.getByLabel('Persona de contacto').fill('Rosa Gil Martín');
    if (isMobile) await expectMobileStackIsOneColumn(shop);
    await expectNoHorizontalOverflow(shop);
    await expectNoSeriousA11yViolations(shop);
    await form.getByTestId('payment-terms-check').check();
    await form.getByRole('button', { name: /Pagar .+ y renovar/ }).click();
    await expect(shop).toHaveURL(/\/aportar\/simulador\?pedido=KR[0-9A-F]{16}&sig=/, NAVIGATION);
    await shop.getByRole('button', { name: 'Confirmar el pago' }).click();
    await expect(shop.getByRole('heading', { level: 1 })).toHaveText('¡Renovado! Gracias por un año más', NAVIGATION);
    const { rows } = await withE2eDb((db) => db.query(`SELECT id, "contactPerson", "amountCents" FROM "Sponsor" WHERE "renewedFromId" = (SELECT id FROM "Sponsor" WHERE name = $1 AND "renewedFromId" IS NULL) AND "paidAt" IS NOT NULL`, [name]));
    expect(rows[0]).toMatchObject({ contactPerson: 'Rosa Gil Martín', amountCents: 25_000 });

    // Ese pago, retenido como si fuera el segundo de la misma renovación: el comercio lo recupera entero con el botón.
    const renewalId = Number(rows[0].id);
    await withE2eDb((db) => db.query(`UPDATE "Sponsor" SET "duplicateHeldUntil" = now() + interval '14 days' WHERE id = $1`, [renewalId]));
    const refundLink = `/${entity.slug}/comercios/renovar/devolver?d=${signSponsorLink(E2E_SERVER_ENV.DATA_HMAC_SECRET ?? '', 'duplicate', renewalId)}`;
    await shop.goto(refundLink);
    await expect(shop.getByRole('heading', { level: 1 })).toHaveText('Recuperar el segundo pago de tu renovación', NAVIGATION);
    await expect(shop.locator('main')).toContainText('347,88');
    await expectNoSeriousA11yViolations(shop);
    // El botón se pulsa sin JavaScript: el formulario tiene que funcionar también así (tiene un plazo de 14 días).
    const plain = await browser.newContext({ javaScriptEnabled: false });
    const noScript = await plain.newPage();
    await noScript.goto(refundLink);
    await expect(noScript.locator('meta[name="referrer"]')).toHaveAttribute('content', 'strict-origin');
    await noScript.getByTestId('sponsor-duplicate-submit').click();
    // Sin JavaScript la página se vuelve a pintar entera y ya dice que está hecho.
    await expect(noScript.getByRole('heading', { level: 1 })).toHaveText('Ya está pedida', NAVIGATION);

    // Darse de baja de los emails de renovación: un clic, y el panel lo dice.
    await shop.goto(optOut![1]!);
    await expect(shop.getByRole('heading', { level: 1 })).toHaveText('Darte de baja de los emails de renovación', NAVIGATION);
    await expectNoSeriousA11yViolations(shop);
    // Y la baja de los emails, igual: sin JavaScript primero (LSSI art. 21.2); se deshace para seguir el recorrido con él.
    await noScript.goto(optOut![1]!);
    await expect(noScript.locator('meta[name="referrer"]')).toHaveAttribute('content', 'strict-origin');
    await noScript.getByTestId('sponsor-optOut-submit').click();
    await expect(noScript.getByRole('heading', { level: 1 })).toHaveText('Ya estás de baja', NAVIGATION);
    await plain.close();
    await withE2eDb((db) => db.query(`UPDATE "Sponsor" s SET "renewalOptOutAt" = NULL FROM "Organization" o WHERE o.id = s."organizationId" AND o.slug = $1`, [entity.slug]));
    await shop.goto(optOut![1]!);
    await shop.getByTestId('sponsor-optOut-submit').click();
    await expect(shop.getByTestId('sponsor-optOut-done')).toBeFocused();
    await shop.goto(optOut![1]!);
    await expect(shop.getByRole('heading', { level: 1 })).toHaveText('Ya estás de baja', NAVIGATION);
    await page.reload();
    await expect(page.getByTestId('moderation-sponsor').filter({ hasText: name }).first()).toContainText('Se ha dado de baja de los emails de renovación');
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
    expect(shopErrors).toEqual([]);
    await shopContext.close();
  });
});
