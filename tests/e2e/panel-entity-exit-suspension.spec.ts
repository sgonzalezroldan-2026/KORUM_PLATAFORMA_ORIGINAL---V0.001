import { expect, test, type Page } from '@playwright/test';
import { totpCode } from '../support/totp';
import { withE2eDb } from './auth-support';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.10d · baja de la entidad y suspensión por el Super-Admin en el navegador (`QA-LEG08`; decisiones 55, 56 y 96 a 99).
 *
 * - Desde los ajustes, una persona firmante guarda el email general, pide la baja con el código de su app y la anula; el aviso fijo del panel lo dice.
 * - Desde la ficha 360º, el Super-Admin suspende la entidad por un motivo grave: el panel enseña el aviso con el motivo y los hechos, rechaza un cambio y la página
 *   pública deja de verse; al levantarla, el panel vuelve a funcionar.
 */

const server = expect.configure({ timeout: 30_000 });
test.describe.configure({ timeout: 240_000 });

async function checkPage(page: Page, errors: string[], isMobile: boolean) {
  await expectNoSeriousA11yViolations(page);
  await expectNoMissingTranslations(page);
  await expectNoHorizontalOverflow(page);
  if (isMobile) await expectMobileStackIsOneColumn(page);
  expect(errors).toEqual([]);
}

/** La última prueba del segundo factor, hace 20 minutos: así la baja pide el código de la app, como en la vida real. */
const ageSecondFactor = (email: string) => withE2eDb((db) => db.query(`UPDATE "Session" s SET "secondFactorVerifiedAt" = now() - interval '20 minutes' FROM "User" u WHERE u.id = s."userId" AND u.email = $1`, [email]));

async function confirmCode(page: Page, secret: string) {
  const dialog = page.getByRole('dialog', { name: 'Confirma que eres tú' });
  await server(dialog).toBeVisible();
  await dialog.getByLabel('Código de la app').fill(totpCode(secret, Date.now() + 30_000));
  await dialog.getByRole('button', { name: 'Verificar' }).click();
  await server(dialog).toBeHidden();
}

test('baja desde el panel: email general, pedirla con el código y anularla; el aviso fijo lo dice', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const slug = entity.slug;

  // Email general de la entidad.
  await page.goto(`/panel/${slug}/ajustes`);
  await page.waitForLoadState('load');
  await page.getByLabel('Email general de la entidad').fill('Secretaria@AMPA-E2E.example');
  await page.getByRole('button', { name: 'Guardar los ajustes' }).click();
  await server(page.getByText('Ajustes guardados.')).toBeVisible();
  await withE2eDb(async (db) => {
    const { rows } = await db.query<{ generalEmail: string }>(`SELECT "generalEmail" FROM "Organization" WHERE slug = $1`, [slug]);
    expect(rows[0]?.generalEmail).toBe('secretaria@ampa-e2e.example');
  });

  // Pedir la baja: se explica lo que pasa, hay que marcar que se entiende y confirmar el código.
  const exit = page.getByTestId('entity-exit');
  await expect(exit).toHaveAttribute('data-status', 'NONE');
  await exit.getByTestId('entity-exit-open').click();
  await expect(exit.getByTestId('entity-exit-effects')).toContainText('no se publica nada nuevo');
  await expect(exit.getByTestId('entity-exit-submit')).toBeDisabled();
  await exit.getByTestId('entity-exit-confirm').check();
  await ageSecondFactor(entity.director);
  await exit.getByTestId('entity-exit-submit').click();
  await confirmCode(page, entity.totpSecret);
  await server(exit).toHaveAttribute('data-status', 'WINDING_DOWN');
  await expect(page.getByTestId('exit-banner')).toContainText('Habéis pedido la baja');
  await expect(page.getByTestId('exit-banner').getByRole('link', { name: 'Registro de actividad y expedientes' })).toBeVisible();
  // El enlace al Modelo 182 abre su bloque plegado en «Hoy» (Sprint 5.28, entrega 4): desde otra página y desde la misma.
  const ajustesUrl = page.url();
  await page.getByTestId('exit-banner').getByRole('link', { name: 'Modelo 182', exact: true }).click();
  await server(page).toHaveURL(new RegExp(`/panel/${slug}#modelo-182$`));
  await expect(page.getByTestId('model182-fold')).toHaveAttribute('open', '');
  await page.getByTestId('model182-fold').locator('summary').click();
  await expect(page.getByTestId('model182-fold')).not.toHaveAttribute('open', '');
  await page.getByTestId('exit-banner').getByRole('link', { name: 'Modelo 182', exact: true }).click();
  await expect(page.getByTestId('model182-fold')).toHaveAttribute('open', '');
  await expect(page.locator('#modelo-182')).toBeInViewport();
  await page.goto(ajustesUrl);
  await withE2eDb(async (db) => {
    const { rows } = await db.query<{ status: string; notices: number }>(
      `SELECT e.status::text AS status, (SELECT count(*)::int FROM "OutboxMessage" m WHERE m."organizationId" = o.id AND m."templateKey" = 'org.standing' AND m."toAddress" = 'secretaria@ampa-e2e.example') AS notices FROM "Organization" o JOIN "OrganizationExit" e ON e."organizationId" = o.id WHERE o.slug = $1`,
      [slug]
    );
    expect(rows[0]).toEqual({ status: 'WINDING_DOWN', notices: 1 });
  });
  await checkPage(page, errors, isMobile);

  // Anularla (el código de hace un momento sigue valiendo).
  await exit.getByTestId('entity-exit-open').click();
  await exit.getByTestId('entity-exit-confirm').check();
  await exit.getByTestId('entity-exit-submit').click();
  await server(exit).toHaveAttribute('data-status', 'NONE');
  await expect(page.getByTestId('exit-banner')).toHaveCount(0);
  await checkPage(page, errors, isMobile);
});

test('suspensión desde la consola: aviso fijo con el motivo, cambios rechazados y página oculta; al levantarla vuelve a funcionar', async ({ page, browser, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const organizationId = await withE2eDb(async (db) => (await db.query<{ id: string }>(`SELECT id FROM "Organization" WHERE slug = $1`, [entity.slug])).rows[0]!.id);

  // El Super-Admin, en otro navegador.
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile });
  const admin = await adminContext.newPage();
  const adminErrors = trackConsoleErrors(admin);
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));

  await admin.goto(`/admin/entidades/${organizationId}#situacion`);
  const block = admin.getByTestId('block-situacion');
  await server(block).toBeVisible();
  await expect(block.getByTestId('org-standing')).toContainText('no tiene ninguna suspensión');
  const form = block.getByTestId('standing-suspend-form');
  await form.getByTestId('standing-reason').selectOption('FRAUD');
  await expect(form.getByTestId('standing-visibility')).toContainText('dejan de verse');
  await form.getByTestId('standing-facts').fill('Pagos con tarjetas que sus titulares no reconocen en varias campañas.');
  await expect(form.getByTestId('standing-suspend-submit')).toBeDisabled();
  await form.getByTestId('standing-suspend-confirm').check();
  await form.getByTestId('standing-suspend-submit').click();
  await server(block.getByTestId('standing-suspension')).toHaveAttribute('data-scope', 'ENTITY');
  await checkPage(admin, adminErrors, isMobile);

  // La entidad lo ve todo, con el aviso fijo, pero no cambia nada.
  await page.goto(`/panel/${entity.slug}`);
  const banner = page.getByTestId('suspension-banner');
  await server(banner).toContainText('Indicios de uso fraudulento');
  await expect(banner).toContainText('Pagos con tarjetas que sus titulares no reconocen');
  await expect(banner).toContainText('no publicar, cambiar, firmar ni mover dinero');
  await page.goto(`/panel/${entity.slug}/ajustes`);
  await page.waitForLoadState('load');
  // Los ajustes quedan en solo lectura, con su explicación (el servidor los rechaza igualmente: lo cubre la prueba de integración).
  await expect(page.getByTestId('settings-suspended')).toContainText('La entidad está suspendida');
  await expect(page.getByRole('button', { name: 'Guardar los ajustes' })).toHaveCount(0);
  // La baja sigue abierta y avisa de que no levanta la suspensión.
  await page.getByTestId('entity-exit-open').click();
  await expect(page.getByTestId('entity-exit-suspended')).toBeVisible();
  await checkPage(page, errors, isMobile);

  // Con un motivo grave, la página pública deja de verse.
  const hidden = await page.request.get(`/${entity.slug}`);
  expect(hidden.status()).toBe(404);

  // Levantarla: todo vuelve a funcionar y no se ha borrado nada.
  await admin.goto(`/admin/entidades/${organizationId}#situacion`);
  await admin.getByTestId('standing-lift').click();
  await server(admin.getByTestId('block-situacion').getByTestId('standing-suspension')).toHaveCount(0);
  await page.goto(`/panel/${entity.slug}`);
  await expect(page.getByTestId('suspension-banner')).toHaveCount(0);
  await withE2eDb(async (db) => {
    const { rows } = await db.query<{ suspended: number; lifted: number }>(
      `SELECT (SELECT count(*)::int FROM "AuditLog" WHERE "organizationId" = $1 AND action = 'organization.suspended') AS suspended, (SELECT count(*)::int FROM "AuditLog" WHERE "organizationId" = $1 AND action = 'organization.suspension_lifted') AS lifted`,
      [organizationId]
    );
    expect(rows[0]).toEqual({ suspended: 1, lifted: 1 });
  });
  await checkPage(page, errors, isMobile);
  await adminContext.close();
});
