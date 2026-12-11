import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.20a3 en el navegador (QA-PAY25, QA-PAY26, QA-FIN11): el coste por devolución y los avisos de riesgo en el motor de reglas, y el coste de devolver en
 * la portada de la consola, en escritorio y en móvil, con accesibilidad, sin desbordes y sin textos sin traducir.
 */

const server = expect.configure({ timeout: 30_000 });

async function enterConsole(page: Page, isMobile: boolean) {
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  return entity;
}

test('el coste por devolución y los avisos de riesgo del motor de reglas: lo imposible no se guarda; guardarlo deja la auditoría', async ({ page, isMobile }) => {
  // Solo en escritorio: cambia valores globales que la otra ejecución leería a la vez.
  test.skip(isMobile, 'Cambia valores compartidos: una sola ejecución.');
  const errors = trackConsoleErrors(page);
  await enterConsole(page, isMobile);
  try {
    await page.goto('/admin/reglas#devoluciones');
    const fee = page.getByTestId('refund-fee');
    await server(fee).toBeVisible();
    await expect(fee.getByTestId('refund-fee-status')).toContainText('Ahora no se asienta ningún coste por devolución.');
    await fee.getByTestId('refund-fee-input').fill('2000');
    await fee.getByTestId('refund-fee-save').click();
    await expect(fee.getByTestId('refund-fee-input')).toHaveAttribute('aria-invalid', 'true');
    await fee.getByTestId('refund-fee-input').fill('0,35');
    await fee.getByTestId('refund-fee-save').click();
    await server(fee.getByTestId('refund-fee-status')).toContainText(/Ahora: 0,35\s€ por devolución\./);
    await expect(fee.getByTestId('refund-fee-status')).toBeFocused();

    const risk = page.getByTestId('risk-alerts');
    await risk.scrollIntoViewIfNeeded();
    await expect(risk.getByTestId('risk-alerts-status')).toContainText(/Contracargos: aviso desde el 1\s%/);
    await risk.getByTestId('risk-alerts-refundAlertBps').fill('0');
    await risk.getByTestId('risk-alerts-save').click();
    await expect(risk.getByTestId('risk-alerts-refundAlertBps')).toHaveAttribute('aria-invalid', 'true');
    await expect(risk.getByTestId('risk-alerts-refundAlertBps')).toBeFocused();
    await risk.getByTestId('risk-alerts-refundAlertBps').fill('12,5');
    await risk.getByTestId('risk-alerts-refundAlertMin').fill('6');
    await risk.getByTestId('risk-alerts-save').click();
    await server(risk.getByTestId('risk-alerts-status')).toContainText(/Devoluciones provocadas: aviso desde el 12,5\s% de los cobros, con al menos 6 devoluciones\./);

    const audit = await withE2eDb((db) => db.query(`SELECT "action" FROM "AuditLog" WHERE "action" IN ('rules.refund_fee_updated', 'rules.risk_alerts_updated') AND "occurredAt" > now() - interval '5 minutes'`));
    expect(new Set(audit.rows.map((row: { action: string }) => row.action))).toEqual(new Set(['rules.refund_fee_updated', 'rules.risk_alerts_updated']));
    await expectNoSeriousA11yViolations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
  } finally {
    await withE2eDb((db) => db.query(`UPDATE "GlobalConfig" SET "refundFeeCents" = 0, "chargebackAlertBps" = 100, "chargebackAlertMin" = 2, "refundAlertBps" = 1000, "refundAlertMin" = 5 WHERE id = 'GLOBAL'`));
  }
});

test('la portada de la consola enseña lo que cuestan las devoluciones y los contracargos, en los tres idiomas', async ({ page, isMobile }) => {
  // Abre la portada entera tres veces y pasa axe: con la base cargada al final de una E2E completa pasaba de los 30 s (N77).
  test.slow();
  const errors = trackConsoleErrors(page);
  await enterConsole(page, isMobile);
  await page.goto('/admin#negocio');
  const panel = page.getByTestId('refund-costs');
  await server(panel).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: 'Coste de devoluciones y contracargos' })).toBeVisible();
  for (const card of ['refunds', 'chargebacks', 'total', 'average', 'commission']) await expect(panel.getByTestId(`refund-costs-${card}`)).toContainText(/€|Aún no hay campañas fallidas/);
  // Con las cifras que haya en la base, dice una de las dos cosas: que la comisión lo cubre o cuánto falta.
  await expect(panel.getByTestId('refund-costs-covered').or(panel.getByTestId('refund-costs-uncovered'))).toBeVisible();
  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoMissingTranslations(page);

  for (const [locale, title] of [['ca', 'Cost de devolucions i retrocessions'], ['en', 'Cost of refunds and chargebacks']] as const) {
    await page.goto(`/${locale}/admin#negocio`);
    await server(page.getByRole('heading', { level: 3, name: title })).toBeVisible();
    await expectNoMissingTranslations(page);
  }
  expect(errors).toEqual([]);
});
