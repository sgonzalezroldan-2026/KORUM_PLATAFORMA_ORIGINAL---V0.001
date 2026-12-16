import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, openFold, openRunning } from './panel-support';

/**
 * QA-FIS16 (Sprint 5.22b, decisiones 42, 51 y 242 a 245): un colegio con ánimo de lucro se da de alta con su forma jurídica (y la explicación de lo que puede
 * hacer), su Estudio no ofrece campañas con presupuesto, sus comercios solo pueden patrocinarle con publicidad y, en su página de comercios amigos, el botón es
 * «Patrocinar el colegio», que solo se abre con la declaración del IVA y su primer evento o venta de vales.
 */

const server = expect.configure({ timeout: 30_000 });
const NAVIGATION = { timeout: 30_000 };

/** El primer evento del colegio, ya a la venta: copia un evento de la semilla (sus columnas únicas y su estado, propios) y lo pone en la entidad. */
async function publishFirstEvent(slug: string): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'gateCode', 'title', 'status', 'raisedCents', 'closesAt', 'totalContributions', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const quoted = copy.map((name) => `"${name}"`).join(', ');
    const fromSource = copy.map((name) => `i."${name}"`).join(', ');
    const walletId = `WLT-ESC-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${quoted}, "walletEscrowId", "organizationId", "title", "status", "raisedCents", "closesAt")
       SELECT ${fromSource}, $1, (SELECT id FROM "Organization" WHERE slug = $2), 'Fiesta de primavera', 'FUNDRAISING'::"InitiativeStatus", 0, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'TICKETING' ORDER BY i.id LIMIT 1 RETURNING id`,
      [walletId, slug]
    );
    return Number(rows[0].id);
  });
}

test('el alta explica lo que puede hacer un colegio con ánimo de lucro', async ({ page }) => {
  const errors = trackConsoleErrors(page);
  await page.goto('/registro-comunidad');
  await page.getByLabel('Forma jurídica').selectOption('SCHOOL_OWNER');
  await expect(page.getByText(/Un colegio con ánimo de lucro vende entradas y vales y recibe patrocinios con publicidad/)).toBeVisible();
  await expectNoSeriousA11yViolations(page);
  expect(errors).toEqual([]);
});

test('Estudio sin campañas con presupuesto, publicidad con un clic y la página de comercios sin donaciones', async ({ page, isMobile }) => {
  test.setTimeout(180_000);
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile, { legalForm: 'SCHOOL_OWNER' });

  await page.goto(`/panel/${entity.slug}/estudio`);
  await server(page.getByTestId('studio-for-profit')).toContainText('Las campañas con presupuesto (donaciones) no están disponibles');
  await openFold(page, 'studio-new-menu');
  await expect(page.getByTestId('studio-new-budget')).toHaveCount(0);
  await expect(page.getByTestId('studio-new-ticketing')).toBeVisible();
  await expect(page.getByTestId('studio-new-vouchers')).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.goto(`/panel/${entity.slug}/ajustes#comercios`);
  const notice = page.getByTestId('sponsor-for-profit-notice');
  await server(notice).toContainText('Marcad la declaración de que podéis facturar con IVA');
  await page.getByTestId('sponsor-vat-declaration').check();
  await page.getByTestId('sponsor-mode-form').getByRole('button', { name: /Guardar/ }).click();
  await server(notice).toContainText('El botón «Patrocinar el colegio» aparecerá');
  // La opción de donación no aparece: no puede volver a ella (decisión 245).
  await expect(page.getByTestId('sponsor-mode-form').getByRole('radio')).toHaveCount(1);
  await expectNoSeriousA11yViolations(page);

  // Visible al público (documentos verificados), aún sin ningún evento: la página no habla de donaciones y el botón no aparece.
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  await page.goto(`/${entity.slug}/comercios`);
  await server(page.getByTestId('sponsor-school')).toContainText(`Ahora ${entity.name} no admite patrocinios`);
  await expect(page.getByTestId('sponsor-cta')).toHaveCount(0);
  await expect(page.getByTestId('sponsor-gets')).toHaveAttribute('data-mode', 'ADVERTISING');
  await expect(page.getByText(`Tu patrocinio llega íntegro a ${entity.name}, para sus actividades.`)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectNoSeriousA11yViolations(page);

  await page.goto(`/${entity.slug}/comercios/patrocinar`);
  await server(page.getByRole('heading', { level: 1, name: `Ahora ${entity.name} no admite patrocinios` })).toBeVisible();
  await expect(page.getByTestId('sponsor-intro')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('con su primer evento, un comercio patrocina el colegio y, al admitirlo, su patrocinio va íntegro al Fondo de actividades', async ({ page, browser, isMobile }) => {
  test.setTimeout(300_000);
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile, { legalForm: 'SCHOOL_OWNER' });
  await page.goto(`/panel/${entity.slug}/ajustes#comercios`);
  await page.getByTestId('sponsor-vat-declaration').check();
  await page.getByTestId('sponsor-mode-form').getByRole('button', { name: /Guardar/ }).click();
  await server(page.getByTestId('sponsor-for-profit-notice')).toContainText('El botón «Patrocinar el colegio» aparecerá');
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  await publishFirstEvent(entity.slug);

  // --- El comercio ve «Patrocinar el colegio» (la portada del portal se regenera cada 60 s) ---
  const shopContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile });
  const shop = await shopContext.newPage();
  const shopErrors = trackConsoleErrors(shop);
  await expect(async () => {
    await shop.goto(`/${entity.slug}/comercios`);
    await expect(shop.getByTestId('sponsor-cta').first()).toHaveText(/Patrocinar el colegio/, { timeout: 2_000 });
  }).toPass({ timeout: 120_000 });
  await expect(shop.getByTestId('sponsor-school')).toContainText('llega íntegro a sus actividades');
  await shop.getByTestId('sponsor-cta').first().click();
  await expect(shop).toHaveURL(/\/comercios\/patrocinar$/, NAVIGATION);
  await expect(shop.getByRole('heading', { level: 1, name: `Patrocina a ${entity.name}` })).toBeVisible(NAVIGATION);
  await expect(shop.getByTestId('sponsor-intro')).toBeVisible();
  if (isMobile) await expectMobileStackIsOneColumn(shop);
  await expectNoHorizontalOverflow(shop);
  await expectNoMissingTranslations(shop);
  await expectNoSeriousA11yViolations(shop);

  // --- Paga el nivel Bronce: 100,00 € + 21,00 € de IVA del colegio + 15,00 € de gestión + 3,15 € de su IVA ---
  const name = `Librería Atenea ${randomUUID().slice(0, 6)}`;
  await shop.getByLabel('Nombre comercial').fill(name);
  await shop.getByLabel('CIF o NIF de facturación').fill('B-12345674');
  await shop.getByLabel('Persona de contacto').fill('Marta López');
  await shop.getByLabel('Teléfono').fill('600 11 22 33');
  await shop.getByLabel('Email para la factura y para pedirte el logotipo').fill(uniqueEmail('libreria'));
  await shop.getByLabel('Dirección del comercio').fill('Calle Mayor 12, 28013 Madrid');
  await shop.locator('label').filter({ hasText: 'Bronce' }).click();
  await expect(shop.getByTestId('sponsor-summary')).toContainText('Total: 139,15 €');
  await shop.getByTestId('payment-terms-check').check();
  await shop.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
  await expect(shop).toHaveURL(/\/aportar\/simulador\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
  await shop.getByRole('button', { name: 'Confirmar el pago' }).click();
  await expect(shop).toHaveURL(/\/comercios\/patrocinar\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
  await server(shop.getByRole('heading', { level: 1, name: '¡Gracias por tu patrocinio!' })).toBeVisible();
  await expectNoSeriousA11yViolations(shop);
  const result = shop.url();

  // --- El colegio lo ve en Aprobaciones, con su destino, y lo admite ---
  await page.goto(`/panel/${entity.slug}/aprobaciones#comercios`);
  await openRunning(page);
  const card = page.getByTestId('moderation-sponsor').filter({ hasText: name });
  await server(card).toContainText('Patrocinio íntegro al Fondo de actividades');
  await expect(card).toContainText('100,00 €');
  await expectNoSeriousA11yViolations(page);
  await card.getByRole('button', { name: /Aprobar comercio/ }).click();
  await server(page.locator('#comercios').getByTestId('approvals-notice')).toContainText(`${name} ya es comercio amigo`);

  // --- La vuelta del pago ya dice que está admitido, y el justificante lleva el destino: el Fondo de actividades del colegio ---
  await shop.goto(result);
  await server(shop.getByText(`${name} ya es comercio amigo del colegio`)).toBeVisible();
  await shop.getByRole('link', { name: 'Ver mis documentos' }).click();
  await expect(shop.getByTestId('sponsor-justificante')).toContainText('Fondo de actividades de', NAVIGATION);
  await expect(shop.getByTestId('sponsor-justificante')).toContainText(name);
  await expectNoSeriousA11yViolations(shop);
  await shopContext.close();
  expect(errors).toEqual([]);
  expect(shopErrors).toEqual([]);
});

test('una entidad sin ánimo de lucro no tiene la página «Patrocinar el colegio»', async ({ page }) => {
  const response = await page.goto('/cervantes/comercios/patrocinar');
  expect(response?.status()).toBe(404);
});
