import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { openFold, registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * QA-PRD05 · Exención por recomendación (Sprint 5.25e, decisión 84), como personas reales: una entidad nueva recomienda a otra que la prueba crea y que ya publica;
 * la tarea diaria le concede 100 € sin comisión, que ve en sus Ajustes y en la cabecera del panel; el Super-Admin la ve en la ficha 360º y en el listado, cambia su
 * importe con una explicación (la entidad lo ve al momento) y encuentra el programa en el motor de reglas. Nunca es dinero. Escritorio y 430 px, axe, sin textos sin
 * traducir ni errores de consola.
 */

test.describe.configure({ timeout: 300_000 });

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const EXPLANATION = 'Ajustamos el importe porque la entidad recomendada abrió también un club deportivo con nosotros.';

async function runQuotaRenewal(request: APIRequestContext) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'QUOTA_RENEWAL'::"JobType", '{}', now(), now())`, [`QUOTA_RENEWAL:e2e-${randomUUID()}`]));
  const response = await request.get('/api/cron/quota-renewal', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

/**
 * Una entidad recomendada propia de la prueba (escritorio y móvil, cada una la suya), con una campaña copiada de la semilla ya publicada (cupos reservados), y la
 * recomendación de `referrerSlug` a ella. Así ninguna otra prueba que suspenda o cierre entidades de la semilla cambia el resultado.
 */
async function referNewEntity(referrerSlug: string): Promise<{ referralId: number; referredName: string; referrerId: string }> {
  const suffix = randomUUID().slice(0, 8);
  const referredName = `Club Recomendado ${suffix}`;
  return withE2eDb(async (db) => {
    const { rows: org } = await db.query(
      `INSERT INTO "Organization" (id, slug, name, "legalName", "legalForm", province, "walletId", "kybStatus", "updatedAt")
       SELECT $1, $2, $3, $4, "legalForm", province, $5, 'VERIFIED'::"KybStatus", now() FROM "Organization" WHERE id = 'CERVANTES' RETURNING id`,
      [`E2E-REF-${suffix}`, `club-recomendado-${suffix}`, referredName, `Asociación ${referredName}`, `WLT-REF-${suffix.toUpperCase()}`]
    );
    const referredId = String(org[0].id);
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set([
      'id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions',
      'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt', 'quotaReservedAt',
      'exemptPurposeType', 'exemptPayeeName', 'exemptActivityOn', 'exemptEvidenceFileId', 'exemptReviewDeadlineAt', 'exemptApprovedAt'
    ]);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt", "quotaReservedAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, $2, $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 100000, now() + interval '30 days', now()
       FROM "Initiative" i WHERE i."organizationId" = 'CERVANTES' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1`,
      [`WLT-ESC-${suffix.slice(0, 6).toUpperCase()}`, referredId, 'Pista nueva del club']
    );
    const { rows } = await db.query(
      `INSERT INTO "EntityReferral" ("referrerOrganizationId", "referredOrganizationId", source)
       SELECT r.id, $2, 'SETTINGS'::"ReferralSource" FROM "Organization" r WHERE r.slug = $1 RETURNING id, "referrerOrganizationId"`,
      [referrerSlug, referredId]
    );
    return { referralId: Number(rows[0].id), referredName, referrerId: String(rows[0].referrerOrganizationId) };
  });
}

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

test('QA-PRD05 · la entidad que recomienda recibe su exención al publicar la recomendada y el Super-Admin la cambia desde la ficha 360º', async ({ page, browser, request }, testInfo) => {
  const isMobile = testInfo.project.name === 'mobile';
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  const { referralId, referredName, referrerId } = await referNewEntity(entity.slug);

  // Antes de que la recomendada publique (o de que la tarea pase), la oferta y la recomendación pendiente.
  await page.goto(`/panel/${entity.slug}/ajustes#recomendar`);
  await expect(page.getByTestId('recommend-reward-offer')).toContainText('100,00 €');
  await expect(page.getByTestId('recommend-referred')).toContainText(referredName);

  // La recomendada ya publica: la tarea diaria decide y concede.
  await runQuotaRenewal(request);
  await expect
    .poll(async () => (await withE2eDb((db) => db.query(`SELECT "rewardStatus" FROM "EntityReferral" WHERE id = $1`, [referralId]))).rows[0].rewardStatus as string | null, { timeout: 15_000 })
    .toBe('GRANTED');

  await page.reload();
  const referred = page.getByTestId('recommend-referred');
  await expect(referred).toContainText(referredName);
  await expect(referred).toContainText('100,00 € sin comisión, hasta el');
  await expect(referred).toContainText('no es dinero');
  await checkPage(page, isMobile);

  await page.goto(`/panel/${entity.slug}`);
  await openFold(page, 'quotas-card');
  await expect(page.getByTestId('quotas-referral')).toContainText('100,00 €');

  // El Super-Admin: el listado y la ficha 360º con lo concedido, y el cambio con su explicación.
  const { context, admin, errors: adminErrors } = await superadmin(browser, page, isMobile);
  await admin.goto(`/admin/entidades/${referrerId}`, NAVIGATION);
  const row = admin.getByTestId(`referral-reward-${referralId}`);
  await expect(row).toContainText(referredName);
  await expect(row).toContainText('100,00 €');
  await row.getByText(`Cambiar o anular la exención por ${referredName}`).click();
  await row.getByTestId(`referral-decide-CHANGE-${referralId}`).check();
  await row.getByTestId(`referral-decide-amount-${referralId}`).fill('150');
  await row.getByTestId(`referral-decide-explanation-${referralId}`).fill(EXPLANATION);
  await row.getByTestId(`referral-decide-submit-${referralId}`).click();
  await server(admin.getByText(`Exención por ${referredName} cambiada`)).toBeVisible();
  await server(admin.getByTestId(`referral-reward-${referralId}`)).toContainText('150,00 €');
  const lot = await withE2eDb(async (db) => (await db.query(`SELECT l."grantedCents", l."remainingCents" FROM "ExemptionLot" l JOIN "EntityReferral" r ON r."rewardLotId" = l.id WHERE r.id = $1`, [referralId])).rows[0]);
  expect(lot).toEqual({ grantedCents: 15_000, remainingCents: 15_000 });
  await checkPage(admin, isMobile);

  await admin.goto('/admin/entidades');
  await expect(admin.getByTestId('referral-list').getByRole('row').filter({ hasText: referredName })).toContainText('150,00 €');
  await admin.goto('/admin/reglas#recomendacion');
  await expect(admin.getByTestId('referral-program')).toBeVisible();
  await expect(admin.getByTestId('referral-program-amount')).toHaveValue(/^100([,.]00)?$/);
  await checkPage(admin, isMobile);

  // La entidad lo ve al momento.
  await page.goto(`/panel/${entity.slug}/ajustes#recomendar`);
  await expect(page.getByTestId('recommend-referred')).toContainText('150,00 € sin comisión');
  // Y el Estudio la usa en su propia línea, detrás del importe exento del alta.
  await page.goto(`/panel/${entity.slug}/estudio?nueva=presupuesto&plantilla=playground`);
  await server(page.getByRole('heading', { level: 1, name: 'Patio y deporte' })).toBeVisible();
  await page.getByLabel('Presupuesto del proveedor (€)').fill('3800');
  await expect(page.getByTestId('studio-tco-lines')).toContainText(/Exención por recomendación\s*150,00\s€ al 0\s% \(ahorro/);
  await checkPage(page, isMobile);
  expect(adminErrors).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});
