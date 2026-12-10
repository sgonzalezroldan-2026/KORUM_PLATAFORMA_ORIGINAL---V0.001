import { randomInt } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { validateTaxId } from '@/core/tax/tax-id';
import { withE2eDb } from './auth-support';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.20c4 · Pagar a KORUM desde el panel algo que no es una deuda (QA-PAY29, decisiones 232 a 234), como personas reales con cobros simulados:
 * - El Super-Admin pide a una entidad un servicio desde la ficha 360º: ve el IVA y el total antes de pedirlo.
 * - La entidad lo ve en «Pagos a KORUM», lo paga entero con el simulador de PAYCOMET y recibe su factura completa.
 * - La entidad hace una aportación voluntaria a KORUM, sin IVA ni factura.
 * - La consola ve los dos pagos en la ficha 360º.
 * Escritorio y 430 px, axe, sin textos sin traducir ni errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const NAVIGATION = { timeout: 45_000 };
const CONCEPT = 'Taller de formación para la junta directiva';

test.describe.configure({ timeout: 300_000 });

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

/** En la página de pago simulada de PAYCOMET, confirma el pago y espera la vuelta con el resultado. Devuelve el pedido `KE`. */
async function payInSimulator(page: Page, isMobile: boolean): Promise<string> {
  await server(page).toHaveURL(/\/liquidaciones\/pago-deuda\/simulador\?pedido=KE[0-9A-F]{16}$/, NAVIGATION);
  const order = new URL(page.url()).searchParams.get('pedido')!;
  await server(page.getByTestId('debt-simulator')).toBeVisible();
  await checkPage(page, isMobile);
  await page.getByRole('button', { name: 'Confirmar el pago' }).click();
  await server(page).toHaveURL(new RegExp(`/liquidaciones/pago-deuda\\?pedido=${order}$`), NAVIGATION);
  await server(page.getByTestId('korum-result-COMPLETED')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Pago recibido' })).toBeVisible();
  return order;
}

test('el Super-Admin pide un servicio; la entidad lo paga con su factura y hace una aportación voluntaria sin IVA; la consola ve los dos pagos', async ({ page, browser, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const organizationId = await withE2eDb(async (db) => String((await db.query(`UPDATE "Organization" SET cif = $2 WHERE slug = $1 RETURNING id`, [entity.slug, validCif()])).rows[0].id));

  // --- La consola: pedir el servicio, con el IVA y el total a la vista antes de pedirlo ---
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await adminContext.newPage();
  const adminErrors = trackConsoleErrors(admin);
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  await admin.goto(`/admin/entidades/${organizationId}#servicios-korum`);
  const block = admin.getByTestId('korum-services-admin');
  await server(block).toBeVisible();
  await expect(block.getByTestId('korum-services-empty')).toBeVisible();
  await expect(admin.getByTestId('korum-payments-admin-empty')).toBeVisible();
  const request = block.getByTestId('korum-service-request');
  await request.getByTestId('korum-service-concept').fill(CONCEPT);
  await request.getByTestId('korum-service-base').fill('123,45');
  await expect(request.getByTestId('korum-service-preview')).toContainText(/IVA \(21\s%\): 25,92\s€/);
  await expect(request.getByTestId('korum-service-preview')).toContainText(/149,37\s€/);
  await checkPage(admin, isMobile);
  await request.getByTestId('korum-service-submit').click();
  await server(admin.getByText(/^Servicio SV-\d+ pedido\. La entidad ya tiene el aviso\.$/).first()).toBeVisible();
  const serviceId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "KorumServiceRequest" WHERE "organizationId" = $1`, [organizationId])).rows[0].id));
  await server(block.getByTestId(`admin-korum-service-${serviceId}`)).toContainText('Pendiente de pago');

  // --- La entidad: «Pagos a KORUM» enseña el servicio con su IVA; lo paga entero con tarjeta ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#pagos-korum`);
  const section = page.getByTestId('korum-payments');
  await server(section).toBeVisible();
  const service = section.getByTestId(`korum-service-${serviceId}`);
  await expect(service).toContainText(CONCEPT);
  await expect(service).toContainText(/25,92\s€/);
  const serviceForm = section.getByTestId(`korum-pay-service-${serviceId}`);
  await expect(serviceForm.getByTestId(`korum-pay-service-${serviceId}-submit`)).toHaveText(/Pagar 149,37\s€ con tarjeta/);
  await checkPage(page, isMobile);
  await serviceForm.getByTestId(`korum-pay-service-${serviceId}-submit`).click();
  const serviceOrder = await payInSimulator(page, isMobile);
  const invoiceLink = page.getByTestId('korum-result-invoice');
  await expect(invoiceLink).toBeVisible();
  const pdf = await page.request.get((await invoiceLink.getAttribute('href'))!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toContain('application/pdf');
  await checkPage(page, isMobile);
  const invoices = await withE2eDb((db) =>
    db.query(`SELECT i."invoiceType" AS type, i."totalAmountCents" AS total FROM "Invoice" i JOIN "EntityDebtPayment" p ON p.id = i."entityDebtPaymentId" WHERE p."paycometOrder" = $1`, [serviceOrder])
  );
  expect(invoices.rows).toEqual([{ type: 'F1', total: 14_937 }]);

  // --- Una aportación voluntaria de 10 € con Bizum: sin IVA ni factura ---
  await page.getByTestId('korum-result-back').click();
  await server(page).toHaveURL(new RegExp(`/panel/${entity.slug}/liquidaciones#pagos-korum$`), NAVIGATION);
  const support = page.getByTestId('korum-support');
  await server(support).toBeVisible();
  await support.locator('summary').click();
  const supportForm = support.getByTestId('korum-pay-support');
  await expect(supportForm).toContainText('Sin IVA ni factura');
  await supportForm.getByTestId('korum-pay-support-amount').fill('3');
  await supportForm.getByTestId('korum-pay-support-submit').click();
  await expect(supportForm.getByText(/al menos 5,00\s€/)).toBeVisible();
  await supportForm.getByTestId('korum-pay-support-amount').fill('10');
  await supportForm.getByTestId('korum-pay-support-method-BIZUM').check();
  await expect(supportForm.getByTestId('korum-pay-support-submit')).toHaveText(/Aportar 10,00\s€ con Bizum/);
  await checkPage(page, isMobile);
  await supportForm.getByTestId('korum-pay-support-submit').click();
  const supportOrder = await payInSimulator(page, isMobile);
  await expect(page.getByTestId('korum-result-invoice')).toHaveCount(0);
  await expect(page.getByTestId('korum-result-receipt')).toBeVisible();

  // --- El historial del panel, también en catalán ---
  await page.goto(`/panel/${entity.slug}/liquidaciones#pagos-korum`);
  const history = page.getByTestId('korum-payment-history');
  await server(history).toBeVisible();
  await expect(history.locator('[data-testid^="korum-payment-invoice-"]')).toHaveCount(1);
  await expect(page.getByTestId('korum-services-closed')).toContainText(CONCEPT);
  await checkPage(page, isMobile);
  await page.goto(`/ca/panel/${entity.slug}/liquidaciones#pagos-korum`);
  await server(page.getByTestId('korum-payment-history')).toBeVisible();
  await checkPage(page, isMobile);

  // --- La consola ve los dos pagos en la ficha 360º y el servicio pagado ---
  await admin.reload();
  const payments = admin.getByTestId('korum-payments-admin');
  await server(payments).toContainText(serviceOrder);
  await expect(payments).toContainText(supportOrder);
  await expect(payments).toContainText('Aportación voluntaria (sin IVA ni factura)');
  await expect(payments).toContainText(/Factura FAC-\d{4}-\d+/);
  await expect(block.getByTestId(`admin-korum-service-${serviceId}`)).toContainText('Pagado');
  await checkPage(admin, isMobile);
  expect(adminErrors).toEqual([]);
  await adminContext.close();
  expect(errors).toEqual([]);
});
