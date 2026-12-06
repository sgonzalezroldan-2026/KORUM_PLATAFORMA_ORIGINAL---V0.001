import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * Sprint 5.20c3b · Baja con deuda (QA-PAY28b, decisiones 197, 215 y 216), como personas reales:
 * - Una entidad debe a KORUM una penalización: en Ajustes ve lo que tiene pendiente, con dónde pagarlo y cómo pedir un acuerdo, y para pedir la baja reconoce
 *   la deuda con su casilla; el aviso fijo del panel lo dice.
 * - Terminado lo que estaba en marcha, la baja queda en «baja operativa» y espera; la entidad paga desde Liquidaciones y, a 0, empiezan sus 30 días de descarga,
 *   con el certificado de saldo cero en PDF.
 * Los pasos de la tarea diaria (`ENTITY_LIFECYCLE`) se ponen aquí con SQL, como los deja ella: esa tarea mira todas las entidades de la base de la E2E, que
 * comparten otras pruebas a la vez (bajas que se piden y se anulan, deudas con sus avisos y alertas). Sus pasos con el código real están en
 * `tests/integration/entity-exit-debts.spec.ts`. Escritorio y 430 px, axe, sin textos sin traducir ni errores de consola.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const PENALTY = 'La entidad publicó un evento con la portería sin PIN y KORUM atendió las reclamaciones de las familias por las entradas duplicadas.';

test.describe.configure({ timeout: 360_000 });

/** Una campaña de presupuesto copiada de la semilla (Cervantes) a la entidad de la prueba y ya cerrada, sin dinero: el incumplimiento se pone sobre ella. */
async function closedCampaign(entity: RegisteredEntity, title: string): Promise<{ initiativeId: number; organizationId: string }> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set([
      'id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions',
      'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt',
      'exemptPurposeType', 'exemptPayeeName', 'exemptActivityOn', 'exemptEvidenceFileId', 'exemptReviewDeadlineAt', 'exemptApprovedAt'
    ]);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 100000, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id, "organizationId"`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, entity.slug, title]
    );
    const initiativeId = Number(rows[0].id);
    await db.query(`UPDATE "Initiative" SET status = 'CLOSED' WHERE id = $1`, [initiativeId]);
    return { initiativeId, organizationId: String(rows[0].organizationId) };
  });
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

/** Desde el formulario de pago de Liquidaciones, paga con el simulador de PAYCOMET y vuelve a la pantalla del resultado. */
async function payFromPanel(page: Page, isMobile: boolean) {
  await page.getByTestId('debt-pay-submit').click();
  await server(page).toHaveURL(/\/liquidaciones\/pago-deuda\/simulador\?pedido=KE[0-9A-F]{16}$/);
  const order = new URL(page.url()).searchParams.get('pedido')!;
  await server(page.getByTestId('debt-simulator')).toBeVisible();
  await checkPage(page, isMobile);
  await page.getByRole('button', { name: 'Confirmar el pago' }).click();
  await server(page).toHaveURL(new RegExp(`/liquidaciones/pago-deuda\\?pedido=${order}$`));
  await server(page.getByTestId('debt-result-COMPLETED')).toContainText('ya se ha descontado de lo que debéis');
}

test('baja con deuda: se reconoce al pedirla, queda en «baja operativa» hasta pagar y, a 0, abre la descarga con el certificado de saldo cero', async ({ page, browser, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const slug = entity.slug;
  const title = `Fiesta de primavera ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { initiativeId, organizationId } = await closedCampaign(entity, title);

  // --- El Super-Admin pone una penalización de 150 € desde la ficha 360º (recorrido del 5.20c3) ---
  const { context: adminContext, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);
  await admin.goto(`/admin/entidades/${organizationId}#deuda-manual`);
  const breach = admin.getByTestId('breach-form');
  await server(breach).toBeVisible();
  await breach.getByTestId('breach-initiative').selectOption(String(initiativeId));
  await breach.getByTestId('breach-reason-OTHER_BREACH').check();
  await breach.getByTestId('breach-amount').fill('150');
  await breach.getByTestId('breach-explanation').fill(PENALTY);
  await breach.getByTestId('breach-submit').click();
  const imposed = admin.getByText(/^DE-\d+: deuda puesta y avisada a la entidad\.$/).first();
  await server(imposed).toBeVisible();
  // Su referencia, para comprobar que «Pedir un acuerdo» llega al buzón ya con ella citada.
  const reference = (await imposed.textContent())?.match(/^DE-\d+/)?.[0];
  expect(reference).toBeDefined();
  expect(adminErrors).toEqual([]);
  await adminContext.close();

  // --- Ajustes: lo que tienen pendiente, dónde pagarlo y cómo pedir un acuerdo, antes de pedir la baja ---
  await page.goto(`/panel/${slug}/ajustes#baja`, NAVIGATION);
  const exit = page.getByTestId('entity-exit');
  await server(exit).toHaveAttribute('data-status', 'NONE');
  const balance = exit.getByTestId('entity-exit-balance');
  await expect(balance).toHaveAttribute('data-pending', 'true');
  await expect(balance.getByTestId('entity-exit-balance-debt')).toContainText(/Debéis a KORUM 150,00\s€/);
  await expect(balance).toContainText('sin plazo máximo');
  await expect(balance.getByTestId('entity-exit-balance-pay')).toHaveAttribute('href', `/panel/${slug}/liquidaciones#deudas`);
  await expect(balance.getByTestId('entity-exit-balance-agreement')).toHaveAttribute('href', `/panel/${slug}/soporte?acuerdo=${reference}#support-korum`);
  await checkPage(page, isMobile);

  // --- Pedir la baja: sin la casilla que reconoce la deuda no se puede ---
  await exit.getByTestId('entity-exit-open').click();
  await expect(exit.getByTestId('entity-exit-debt-effect')).toContainText('no se perdona al salir');
  await exit.getByTestId('entity-exit-confirm').check();
  await expect(exit.getByTestId('entity-exit-submit')).toBeDisabled();
  await exit.getByTestId('entity-exit-acknowledge').check();
  await expect(exit.getByTestId('entity-exit-submit')).toBeEnabled();
  await checkPage(page, isMobile);
  await exit.getByTestId('entity-exit-submit').click();
  await server(exit).toHaveAttribute('data-status', 'WINDING_DOWN');
  const banner = page.getByTestId('exit-banner');
  await expect(banner.getByTestId('exit-banner-phase')).toContainText('Lo que está en marcha termina con sus reglas');
  await expect(banner.getByTestId('exit-banner-debt')).toContainText(/Debéis a KORUM 150,00\s€/);
  const acknowledged = await withE2eDb((db) =>
    db.query(`SELECT "debtAcknowledgedAt" IS NOT NULL AS ack, "acknowledgedDebtCents" AS debt, "acknowledgedOpenCases" AS cases FROM "OrganizationExit" WHERE "organizationId" = $1`, [organizationId])
  );
  expect(acknowledged.rows[0]).toEqual({ ack: true, debt: 15_000, cases: 0 });
  await checkPage(page, isMobile);

  // --- La tarea diaria: ya no queda nada en marcha, pero se debe algo → «baja operativa», que espera sin plazo ---
  await withE2eDb((db) => db.query(`UPDATE "OrganizationExit" SET "operationalAt" = now() WHERE "organizationId" = $1 AND status = 'WINDING_DOWN'`, [organizationId]));
  await page.reload();
  await server(banner.getByTestId('exit-banner-phase')).toContainText('«baja operativa», sin plazo máximo');
  await expect(exit.getByTestId('entity-exit-current')).toContainText('Ya terminó lo que estaba en marcha');
  await expect(exit.getByTestId('entity-exit-open')).toBeVisible();
  await checkPage(page, isMobile);

  // --- Paga lo que debe desde Liquidaciones (recorrido del 5.20c2) ---
  await exit.getByTestId('entity-exit-balance-pay').click();
  await server(page).toHaveURL(new RegExp(`/panel/${slug}/liquidaciones#deudas$`), NAVIGATION);
  const form = page.getByTestId('debt-payment-form');
  await server(form).toBeVisible();
  await expect(form.getByTestId('debt-pay-amount')).toHaveValue('150,00');
  await expect(form.getByTestId('debt-pay-settles')).toContainText('quedan saldadas todas vuestras deudas con KORUM');
  await payFromPanel(page, isMobile);
  await expect(page.getByTestId('debt-result-outstanding')).toContainText(/0,00\s€/);
  await checkPage(page, isMobile);

  // --- A 0, la baja ya no espera por la deuda ---
  await page.goto(`/panel/${slug}/ajustes#baja`, NAVIGATION);
  await server(exit.getByTestId('entity-exit-balance')).toHaveAttribute('data-pending', 'false');
  await expect(exit.getByTestId('entity-exit-balance')).toContainText('No debéis nada a KORUM ni tenéis contracargos abiertos que se os puedan reclamar.');
  await expect(banner.getByTestId('exit-banner-debt')).toHaveCount(0);

  // --- La tarea diaria abre los 30 días de descarga: el certificado de saldo cero, en Ajustes y en el aviso fijo ---
  await withE2eDb((db) =>
    db.query(`UPDATE "OrganizationExit" SET status = 'DOWNLOAD_WINDOW', "downloadStartsAt" = now(), "downloadEndsAt" = now() + interval '30 days' WHERE "organizationId" = $1`, [organizationId])
  );
  await page.reload();
  await server(exit).toHaveAttribute('data-status', 'DOWNLOAD_WINDOW');
  await expect(exit.getByTestId('entity-exit-current')).toContainText('Podéis descargar vuestros datos hasta el');
  await expect(banner.getByTestId('exit-banner-held')).toHaveCount(0);
  await expect(banner.getByTestId('exit-banner-certificate')).toBeVisible();
  const certificateHref = await exit.getByTestId('entity-exit-certificate').getAttribute('href');
  expect(certificateHref).toBe(`/api/panel/saldo-cero?org=${slug}&lang=es`);
  await checkPage(page, isMobile);
  const certificate = await page.request.get(certificateHref!);
  expect(certificate.status()).toBe(200);
  expect(certificate.headers()['content-type']).toContain('application/pdf');
  expect(certificate.headers()['content-disposition']).toMatch(/certificado-saldo-cero-\d{4}-\d{2}-\d{2}\.pdf/);
  const downloads = await withE2eDb((db) =>
    db.query(`SELECT COUNT(*)::int AS n FROM "AuditLog" WHERE "action" = 'organization.zero_balance_certificate_downloaded' AND "organizationId" = $1`, [organizationId])
  );
  expect(downloads.rows[0].n).toBe(1);
  expect(errors).toEqual([]);
});
