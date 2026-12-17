import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { emailTo, withE2eDb } from './auth-support';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.25d · QA-PRD04: una entidad con una semana de alta sin campaña recibe su recordatorio con la baja en el pie, la baja se hace desde el enlace y se
 * deshace en los Ajustes, y la consola abre con «Requiere tu atención» (documentos por revisar) por encima del negocio.
 */

const server = expect.configure({ timeout: 30_000 });
test.describe.configure({ timeout: 240_000 });

async function runReminders(request: APIRequestContext) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'ENTITY_REMINDERS'::"JobType", '{}', now(), now())`, [`ENTITY_REMINDERS:e2e-${randomUUID()}`]));
  const response = await request.get('/api/cron/entity-reminders', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

test('recordatorio sin primera campaña: llega con la baja, se da de baja desde el enlace y se vuelve a activar en Ajustes', async ({ page, request, browser, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "createdAt" = now() - interval '8 days' WHERE "slug" = $1`, [entity.slug]));

  const since = Date.now();
  await runReminders(request);
  const email = await emailTo(entity.director, since, (text) => text.includes('recordatorios/baja'));
  expect(email).toContain('Lleváis una semana en KORUM');
  const link = /(\/recordatorios\/baja\?t=[^\s)\]>"]+)/.exec(email)![1]!;

  // Abrir el enlace no cambia nada: hay que pulsar el botón.
  // Sin JavaScript (o antes de que cargue) el botón también da de baja (LSSI art. 21.2); después se vuelve a activar para seguir el recorrido con él.
  const plain = await browser.newContext({ javaScriptEnabled: false });
  const noScript = await plain.newPage();
  await noScript.goto(link);
  // Solo el origen: ni la ruta ni la firma del enlace viajan en `Referer`.
  await expect(noScript.locator('meta[name="referrer"]')).toHaveAttribute('content', 'strict-origin');
  await noScript.getByTestId('reminder-optout-submit').click();
  // Sin JavaScript la página se vuelve a pintar entera y ya dice que está hecho.
  await server(noScript.getByRole('heading', { level: 1 })).toHaveText('Listo: no te enviaremos más recordatorios');
  await plain.close();
  const restored = await withE2eDb((db) => db.query(`UPDATE "User" SET "entityRemindersOffAt" = NULL WHERE "entityRemindersOffAt" IS NOT NULL AND id IN (SELECT "userId" FROM "OrganizationMember" WHERE "organizationId" = (SELECT id FROM "Organization" WHERE slug = $1))`, [entity.slug]));
  expect(restored.rowCount).toBe(1);

  await page.goto(link);
  await server(page.getByRole('heading', { level: 1, name: 'Dejar de recibir recordatorios' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await page.getByTestId('reminder-optout-submit').click();
  await server(page.getByTestId('reminder-optout-done')).toBeFocused();

  await page.goto(`/panel/${entity.slug}/ajustes#recordatorios`);
  const toggle = page.getByTestId('reminder-preference-toggle');
  await server(toggle).not.toBeChecked();
  await toggle.check();
  await server(page.getByTestId('reminder-preference').getByRole('status')).toHaveText('Guardado: te enviaremos los recordatorios.');
  await expectNoHorizontalOverflow(page);
  await expectNoSeriousA11yViolations(page);
  await page.reload();
  await server(toggle).toBeChecked();

  await page.goto('/recordatorios/baja?t=no-vale');
  await server(page.getByRole('heading', { level: 1, name: 'Este enlace no es válido' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('la consola abre con «Requiere tu atención», con los documentos por revisar, y el negocio debajo', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  // Lleva tanto esperando que sale de las primeras de la cola (se enseñan las diez más antiguas).
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'SUBMITTED', "kybSubmittedAt" = '2020-01-01T00:00:00Z' WHERE "slug" = $1`, [entity.slug]));

  await page.goto('/admin');
  const attention = page.getByTestId('admin-attention');
  await server(attention.getByRole('heading', { level: 2, name: 'Requiere tu atención' })).toBeVisible();
  const above = (await attention.boundingBox())!.y;
  expect((await page.getByTestId('admin-business').boundingBox())!.y).toBeGreaterThan(above);
  const queue = page.getByTestId('document-queue');
  await expect(queue).toContainText('Lleva más de 48 horas esperando.');
  await expect(queue.getByRole('link', { name: /Revisar/ }).first()).toBeVisible();
  for (const id of ['documentos', 'avisos', 'repartos', 'salud-de-precios']) await expect(attention.locator(`#${id}`)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
  if (isMobile) await expectMobileStackIsOneColumn(page);
  expect(errors).toEqual([]);
});
