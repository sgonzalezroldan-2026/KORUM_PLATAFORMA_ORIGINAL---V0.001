import { expect, test, type Page } from '@playwright/test';
import { uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, openRunning } from './panel-support';

/**
 * QA-COM12 · Sprint 5.16b · Comercios en dos modos: pantallas y pago, como personas reales con cobros simulados (`PAYCOMET_MODE=mock`).
 *
 * - **Página de comercios:** dice primero qué recibe un comercio en el modo de la entidad y deja elegir la campaña (revisión R-42).
 * - **Pago:** no avanza sin la casilla de las condiciones para comercios; su ventana dice lo que se acepta, los 70 días hasta el Fondo de actividades, qué pasa
 *   si el pago llega con la campaña cerrada y qué datos verá la entidad.
 * - **Panel:** la entidad ve la dirección y la web del comercio que dona, activa el agradecimiento con el nombre (sale solo el nombre, sin categoría) y pasa a
 *   publicidad con su declaración de IVA. En `1440×900` y `430×932`, con axe y sin errores de consola.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });

test.describe.configure({ timeout: 300_000 });

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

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

/** Rellena el formulario de un comercio que dona (entidad en donación) y paga con Bizum en el simulador. */
async function donateAsBusiness(page: Page, slug: string, name: string, email: string) {
  await page.goto(`/${slug}/comercios`);
  await page.getByTestId('sponsor-campaign-cta').first().click();
  await expect(page).toHaveURL(/\/iniciativas\/\d+\/aportar\?modo=comercio$/, NAVIGATION);
  const modal = page.locator('#checkout-modal');
  await expect(modal).toBeVisible(NAVIGATION);
  await modal.getByLabel('Nombre comercial').fill(name);
  await modal.getByLabel('CIF o NIF de facturación').fill('B-12345674');
  await modal.getByLabel('Persona de contacto').fill('Ana Soler');
  await modal.getByLabel('Teléfono').fill('600 11 22 33');
  await modal.getByLabel('Email para enviarte tus documentos').fill(email);
  await modal.getByLabel('Dirección del comercio').fill('Calle Mayor 12, 08001 Barcelona');
  await modal.getByLabel('Página web (opcional)').fill('www.ferreteriasol.es');
  await modal.getByRole('group', { name: '1. Elige el importe de tu donación' }).locator('label').first().click();
  await modal.locator('#chk-form-comercio').getByTestId('payment-terms-check').check();
  await modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
  await expect(page).toHaveURL(/\/aportar\/simulador\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
  await page.getByRole('button', { name: 'Confirmar el pago' }).click();
  await expect(page).toHaveURL(/\/aportar\/resultado\?pedido=KS/, NAVIGATION);
}

test.describe('QA-COM12 · página de comercios y pago con la casilla', () => {
  test('qué recibe el comercio, elegir campaña y no pagar sin aceptar las condiciones', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    // San José está en donación y tiene la Ley 49/2002 acreditada.
    await page.goto('/san-jose/comercios');
    const gets = page.getByTestId('sponsor-gets');
    await expect(gets).toHaveAttribute('data-mode', 'DONATION');
    await expect(gets).toContainText('¿Qué recibe tu comercio?');
    await expect(gets).toContainText('certificado de donación');
    await expect(gets).not.toContainText(/Bronce|Plata|Oro/);
    const campaigns = page.getByRole('list', { name: 'Elige la iniciativa que quieres apoyar' });
    await expect(campaigns.getByTestId('sponsor-campaign-cta').first()).toBeVisible();
    await checkPage(page, isMobile);

    await campaigns.getByTestId('sponsor-campaign-cta').first().click();
    await expect(page).toHaveURL(/\/iniciativas\/\d+\/aportar\?modo=comercio$/, NAVIGATION);
    const modal = page.locator('#checkout-modal');
    await expect(modal).toBeVisible(NAVIGATION);
    const form = modal.locator('#chk-form-comercio');
    await expect(form.getByTestId('sponsor-intro')).toContainText('certificado de donación');
    await expect(form.getByTestId('sponsor-terms-line')).toContainText('una donación, nunca');
    await form.getByLabel('Razón social (o apellidos y nombre si eres autónomo)').fill('Ferretería Sol');
    await form.getByLabel('CIF o NIF de facturación').fill('B-12345674');
    await form.getByLabel('Persona de contacto').fill('Ana Soler');
    await form.getByLabel('Teléfono').fill('600 11 22 33');
    await form.getByLabel('Email para enviarte tus documentos').fill('ana@sol.example');

    // Sin dirección, el foco va al campo; con ella y sin la casilla, al aviso de la casilla.
    await form.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await expect(form.getByLabel('Dirección del comercio')).toBeFocused();
    await form.getByLabel('Dirección del comercio').fill('Calle Mayor 12, 28013 Madrid');
    await form.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await expect(form.getByTestId('payment-terms-error')).toHaveText('Marca la casilla para continuar.');
    await expect(form.getByTestId('payment-terms-check')).toBeFocused();
    await expect(page).toHaveURL(/\/aportar\?modo=comercio$/);

    // La ventana del resumen: lo que acepta, los 70 días y qué datos verá la entidad; se cierra sin perder lo escrito.
    await form.getByTestId('payment-terms-open').click();
    const conditions = page.getByTestId('conditions-dialog').filter({ hasText: 'Los datos de tu comercio' });
    await expect(conditions).toBeVisible();
    await expect(conditions.getByTestId('conditions-accept')).toContainText('70 días');
    await expect(conditions.getByTestId('conditions-accept')).toContainText('campaña ya cerrada');
    await expect(conditions.getByTestId('conditions-data')).toContainText('dirección y página web');
    await expect(conditions.getByTestId('conditions-data')).toContainText('Modelo 182');
    await expect(conditions.getByRole('link', { name: /Leer las condiciones completas/ })).toHaveAttribute('href', /\/condiciones\/comercios$/);
    await expectNoSeriousA11yViolations(page);
    await conditions.getByRole('button', { name: 'Cerrar' }).last().click();
    await expect(form.getByLabel('Dirección del comercio')).toHaveValue('Calle Mayor 12, 28013 Madrid');

    await form.getByTestId('payment-terms-check').check();
    await form.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await expect(page).toHaveURL(/\/aportar\/simulador\?pedido=KS[0-9A-F]{16}&sig=/, NAVIGATION);
    expect(errors).toEqual([]);
  });
});

test.describe('QA-COM12 · el panel de la entidad: contacto, agradecimiento y modo', () => {
  test('la entidad ve el contacto, agradece solo con el nombre y pasa a publicidad con su declaración', async ({ page, browser, isMobile }, testInfo) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    await openCampaign(entity.slug, 'Toldos para el patio');

    // Un comercio dona desde la página de comercios de la entidad.
    const shopContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const shop = await shopContext.newPage();
    const shopErrors = trackConsoleErrors(shop);
    const name = `Ferretería Sol ${testInfo.project.name} ${Date.now().toString(36)}`;
    await donateAsBusiness(shop, entity.slug, name, uniqueEmail('ferreteria'));

    // En la bandeja: dirección y web, sin datos de factura (es una donación).
    await page.goto(`/panel/${entity.slug}/aprobaciones#comercios`);
    await openRunning(page);
    const card = page.getByTestId('moderation-sponsor').filter({ hasText: name });
    await server(card).toBeVisible();
    await expect(card.getByTestId('sponsor-contact')).toContainText('Calle Mayor 12, 08001 Barcelona');
    await expect(card.getByTestId('sponsor-contact').getByRole('link', { name: /ferreteriasol\.es/ })).toHaveAttribute('href', 'https://www.ferreteriasol.es');
    await expect(card.getByTestId('sponsor-billing')).toHaveCount(0);
    await checkPage(page, isMobile);

    // Sin activar el agradecimiento, la página pública no enseña su nombre.
    await shop.goto(`/${entity.slug}/comercios`);
    await expect(shop.getByTestId('sponsor-thanks')).toHaveCount(0);

    // Una persona firmante activa el agradecimiento en los ajustes.
    await page.goto(`/panel/${entity.slug}/ajustes#comercios`);
    const thanks = page.getByTestId('sponsor-thanks-form');
    await server(thanks).toBeVisible();
    await thanks.getByLabel('Agradecer con su nombre a los comercios que donan').check();
    await thanks.getByRole('button', { name: 'Guardar' }).click();
    await expect(page.getByTestId('approvals-notice').filter({ hasText: 'el agradecimiento ya se ve' })).toBeVisible();
    await checkPage(page, isMobile);

    await expect
      .poll(
        async () => {
          await shop.goto(`/${entity.slug}/comercios`);
          return shop.getByTestId('sponsor-thanks').count();
        },
        { timeout: 30_000 }
      )
      .toBe(1);
    const thanked = shop.getByTestId('sponsor-thanks');
    await expect(thanked).toContainText(name);
    await expect(thanked).not.toContainText(/Categoría|€/);
    await checkPage(shop, isMobile);

    // Desde su tarjeta, la entidad quita su nombre del agradecimiento (por ejemplo, porque el comercio lo pide).
    await page.goto(`/panel/${entity.slug}/aprobaciones#comercios`);
    await openRunning(page);
    const toggle = page.getByTestId('moderation-sponsor').filter({ hasText: name }).getByTestId('sponsor-thanks-toggle');
    await server(toggle).toBeVisible();
    await toggle.getByRole('button', { name: 'No mostrar su nombre en «Gracias a…»' }).click();
    await expect(page.getByTestId('approvals-notice').filter({ hasText: 'su nombre ya no sale' })).toBeVisible();
    await expect(toggle).toContainText('Su nombre no sale en vuestro agradecimiento.');
    await expect
      .poll(
        async () => {
          await shop.goto(`/${entity.slug}/comercios`);
          return shop.getByTestId('sponsor-thanks').count();
        },
        { timeout: 30_000 }
      )
      .toBe(0);
    await page.goto(`/panel/${entity.slug}/ajustes#comercios`);

    // Pasar a publicidad pide la declaración de IVA.
    const mode = page.getByTestId('sponsor-mode-form');
    await mode.getByLabel(/Patrocinio con publicidad/).check();
    await mode.getByRole('button', { name: 'Guardar el modo' }).click();
    await expect(mode.getByRole('alert')).toContainText('Marca la declaración');
    await mode.getByTestId('sponsor-vat-declaration').check();
    await mode.getByRole('button', { name: 'Guardar el modo' }).click();
    await expect(page.getByTestId('approvals-notice').filter({ hasText: 'patrocinan con publicidad' })).toBeVisible();
    await expect(page.getByTestId('sponsor-mode-form')).toContainText('Declarasteis que podéis facturar con IVA');
    await expect
      .poll(
        async () => {
          await shop.goto(`/${entity.slug}/comercios`);
          return shop.getByTestId('sponsor-gets').getAttribute('data-mode');
        },
        { timeout: 30_000 }
      )
      .toBe('ADVERTISING');

    expect(errors).toEqual([]);
    expect(shopErrors).toEqual([]);
    await shopContext.close();
  });
});
