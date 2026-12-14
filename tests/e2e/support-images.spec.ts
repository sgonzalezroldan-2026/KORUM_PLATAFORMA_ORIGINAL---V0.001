import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import sharp from 'sharp';
import { codeTo, emailTo, uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.24a · QA-LEG07 como personas reales con la compilación de producción:
 *  - una familia denuncia una respuesta del centro, KORUM la oculta desde la consola y la familia ve el aviso en su lugar (`L-121`);
 *  - una familia pide retirar una imagen desde el enlace que hay junto a ella, quienes firman reciben el plazo de 72 horas, pasado el plazo la consola lo avisa,
 *    KORUM la retira desde la ficha de la entidad, la imagen deja de servirse y la petición se cierra (`L-008`, `L-102`).
 * Axe, 430 px, textos traducidos y sin errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });

test.describe.configure({ timeout: 420_000 });

async function ownNetwork(page: Page) {
  const octet = () => 1 + Math.floor(Math.random() * 250);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` });
}

async function signInWithCode(page: Page, email: string) {
  await page.getByLabel('Tu email').fill(email);
  const since = Date.now();
  await page.getByRole('button', { name: 'Prefiero un código de 6 dígitos' }).click();
  await expect(page.getByRole('heading', { name: 'Escribe el código' })).toBeFocused({ timeout: 30_000 });
  await page.getByLabel('Código de 6 dígitos').fill(await codeTo(email, since));
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
}

async function signInFamily(page: Page, email: string, next: string) {
  await ownNetwork(page);
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await signInWithCode(page, email);
  await server(page).toHaveURL(new RegExp(`${next.replace(/\//g, '\\/')}$`));
}

/** Una campaña abierta en la entidad de la prueba (copia de la semilla de Cervantes). */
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
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = $4 AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [walletId, slug, title, 'cervantes']
    );
    return Number(rows[0].id);
  });
}

/** Pasa la tarea diaria de mantenimiento como lo haría el cron, en una ejecución propia: la del hueco actual puede haberla gastado otra prueba. */
async function runHousekeeping(request: APIRequestContext) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'OPS_HOUSEKEEPING'::"JobType", '{}', now(), now())`, [`OPS_HOUSEKEEPING:e2e-${randomUUID()}`]));
  const response = await request.get('/api/cron/ops-housekeeping', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

async function makeSuperadmin(email: string) {
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [email]));
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

async function askTheCentre(page: Page, subject: string, message: string): Promise<string> {
  const form = page.locator('form').filter({ has: page.getByLabel('Tu mensaje') });
  await expect(form.getByLabel('Sobre qué quieres preguntar')).toBeVisible({ timeout: 30_000 });
  if (subject) await form.getByLabel('Asunto').fill(subject);
  await form.getByLabel('Tu mensaje').fill(message);
  await form.getByRole('button', { name: 'Enviar consulta' }).click();
  const sent = page.getByTestId('support-sent');
  await server(sent).toBeVisible({ timeout: 120_000 });
  const code = /TCK-[A-HJKMNP-Z2-9]{6}/.exec((await sent.textContent()) ?? '')?.[0];
  expect(code).toBeTruthy();
  return code!;
}

test.describe('Sprint 5.24a · denunciar una respuesta y retirar una imagen', () => {
  test('la familia denuncia la respuesta del centro y KORUM la oculta', async ({ page, browser, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);

    const familyContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const family = await familyContext.newPage();
    const familyErrors = trackConsoleErrors(family);
    const familyEmail = uniqueEmail('familia-denuncia');
    await signInFamily(family, familyEmail, `/${entity.slug}/ayuda`);
    const code = await askTheCentre(family, 'El horario de la fiesta', 'Queríamos saber a qué hora empieza la fiesta de fin de curso.');

    await page.goto(`/panel/${entity.slug}/soporte`);
    const card = page.locator(`[data-ticket-code="${code}"]`);
    await server(card).toBeVisible();
    await card.getByLabel('Vuestra respuesta').fill('Empieza cuando empiece, preguntad menos.');
    await card.getByRole('button', { name: 'Enviar respuesta' }).click();
    await server(card.getByTestId('support-ticket-reply')).toContainText('preguntad menos');

    // --- La familia la denuncia, con un motivo de la lista ---
    await family.goto('/mi-cuenta');
    const thread = family.getByTestId('support-list');
    await server(thread).toContainText('preguntad menos');
    await thread.getByRole('button', { name: 'Denunciar esta respuesta' }).click();
    await expect(thread.getByLabel('Motivo de la denuncia')).toBeFocused();
    await checkPage(family, isMobile);
    await thread.getByRole('button', { name: 'Enviar denuncia' }).click();
    await server(family.getByTestId('support-reported')).toContainText('KORUM la revisará');

    // --- KORUM la ve en su bandeja, sin el email de la familia, y la oculta (quien dirige pasa a ser Super-Admin después: como tal no contesta por un centro) ---
    await makeSuperadmin(entity.director);
    await page.goto('/admin/soporte');
    const report = page.getByTestId('support-report').filter({ hasText: code });
    await server(report).toBeVisible();
    await expect(report).toContainText('preguntad menos');
    await expect(report).toContainText('ofensiva o falta al respeto');
    await expect(page.locator('body')).not.toContainText(familyEmail);
    await checkPage(page, isMobile);
    await report.getByTestId('support-report-hide').click();
    await server(page.getByTestId('support-report').filter({ hasText: code })).toHaveCount(0);

    // --- La familia ve que se ha ocultado, y el texto ya no sale ---
    await family.reload();
    await server(family.getByTestId('support-message-hidden')).toContainText('KORUM ha ocultado esta respuesta.');
    await expect(family.getByTestId('support-list')).not.toContainText('preguntad menos');
    await page.goto(`/panel/${entity.slug}/soporte`);
    const hiddenCard = page.locator(`[data-ticket-code="${code}"]`);
    await server(hiddenCard).toBeVisible();
    // La entidad sí conserva su texto, con el aviso de que la familia ya no lo ve.
    await expect(hiddenCard.getByTestId('support-ticket-reply')).toContainText('KORUM ha ocultado esta respuesta tras una denuncia: la familia ya no la ve.');

    expect(errors).toEqual([]);
    expect(familyErrors).toEqual([]);
    await familyContext.close();
  });

  test('la familia pide retirar una imagen; pasadas 72 horas KORUM la retira y deja de servirse', async ({ page, browser, request, isMobile }, testInfo) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    const title = `Patio nuevo ${testInfo.project.name} ${randomUUID().slice(0, 6)}`;
    const initiativeId = await openCampaign(entity.slug, title);

    const photo = await sharp({ create: { width: 800, height: 500, channels: 3, background: { r: 40, g: 120, b: 90 } } }).jpeg().toBuffer();
    await page.goto(`/panel/${entity.slug}/estudio?iniciativa=${initiativeId}`);
    const cover = page.getByTestId('initiative-cover');
    await server(cover.getByRole('heading', { name: 'Imagen de la campaña' })).toBeVisible({ timeout: 60_000 });
    await cover.locator('input[type=file]').setInputFiles({ name: 'patio.jpg', mimeType: 'image/jpeg', buffer: photo });
    await cover.getByLabel(/Confirmo que en la imagen no aparece/).check();
    await cover.getByRole('button', { name: 'Subir imagen' }).click();
    await server(cover.getByTestId('initiative-cover-done')).toContainText('Imagen de la campaña publicada', { timeout: 60_000 });
    const src = (await cover.getByTestId('initiative-cover-preview').getAttribute('src'))!;
    expect((await request.get(src)).status()).toBe(200);

    // --- La familia usa el enlace que hay junto a la imagen: llega a la ayuda con la petición ya elegida ---
    const familyContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const family = await familyContext.newPage();
    const familyErrors = trackConsoleErrors(family);
    await ownNetwork(family);
    await family.goto(`/${entity.slug}/iniciativas/${initiativeId}`);
    await server(family.getByRole('heading', { level: 1, name: title })).toBeVisible({ timeout: 45_000 });
    await family.getByRole('link', { name: /Pedir que se retire esta imagen/ }).first().click();
    await server(family).toHaveURL(/\/ayuda\?tema=imagen/);
    // Sin sesión: al entrar vuelve a la misma petición, con su tema y de qué imagen se trata.
    await family.getByTestId('support-login').getByRole('link').click();
    const familyEmail = uniqueEmail('familia-imagen');
    await signInWithCode(family, familyEmail);
    await server(family).toHaveURL(/\/ayuda\?tema=imagen&de=/);
    // La dirección no acumula anclas y el formulario queda a la vista.
    expect(family.url()).not.toContain('#support-title#');
    await expect(family.locator('#support-title')).toBeInViewport({ timeout: 30_000 });
    await server(family.getByLabel('Sobre qué quieres preguntar')).toHaveValue('IMAGE_REMOVAL', { timeout: 30_000 });
    await expect(family.getByLabel('Asunto')).toHaveValue(new RegExp('^Retirar una imagen: '));
    await checkPage(family, isMobile);
    const since = Date.now();
    const code = await askTheCentre(family, '', 'En la foto de la campaña se reconoce a mi hija. Pido que se retire, por favor.');
    const notice = await emailTo(entity.director, since, (body) => body.includes(code));
    expect(notice).toMatch(/72 horas|Plazo/i);

    // --- El centro no puede darla por resuelta sin decir que la ha retirado ---
    await page.goto(`/panel/${entity.slug}/soporte`);
    const card = page.locator(`[data-ticket-code="${code}"]`);
    await server(card).toBeVisible();
    await card.getByRole('button', { name: 'Resolver sin responder' }).click();
    const removedBox = card.getByLabel('Hemos retirado la imagen');
    await expect(removedBox).toBeFocused();
    await expect(card.getByRole('alert').filter({ hasText: 'marcad que habéis retirado la imagen' })).toBeVisible();
    await checkPage(page, isMobile);

    // --- Con la casilla marcada se resuelve sin escribir: la familia recibe el aviso, dicho como lo que indica la entidad ---
    await family.goto(`/${entity.slug}/ayuda?tema=imagen&de=Otra%20foto`);
    const sinceOther = Date.now();
    const other = await askTheCentre(family, '', 'En otra foto también se reconoce a mi hija. Pido que se retire.');
    await page.goto(`/panel/${entity.slug}/soporte`);
    const otherCard = page.locator(`[data-ticket-code="${other}"]`);
    await server(otherCard).toBeVisible();
    await otherCard.getByLabel('Hemos retirado la imagen').check();
    await otherCard.getByRole('button', { name: 'Resolver sin responder' }).click();
    await expect(otherCard.getByTestId('support-resolve-confirm')).toContainText('solo recibirá el aviso de que la imagen se ha retirado');
    await otherCard.getByRole('button', { name: 'Sí, resolver sin responder' }).click();
    // Sin ninguna imagen cambiada ni borrada desde que se pidió, se pregunta antes de darla por retirada (N153).
    await server(otherCard.getByTestId('support-unchanged-confirm')).toContainText('No detectamos cambios recientes en las imágenes de vuestra entidad');
    await checkPage(page, isMobile);
    await otherCard.getByRole('button', { name: 'Sí, ya la hemos retirado' }).click();
    const declared = await emailTo(familyEmail, sinceOther, (body) => body.includes(other) && body.includes('nos indica'));
    expect(declared).toContain('ha retirado la imagen');

    // --- Pasan las 72 horas sin resolverse: la tarea diaria lo avisa en la consola ---
    await withE2eDb((db) => db.query(`UPDATE "SupportTicket" SET "createdAt" = now() - interval '73 hours' WHERE "ticketCode" = $1`, [code]));
    await runHousekeeping(request);
    await makeSuperadmin(entity.director);
    await page.goto('/admin');
    await server(page.getByTestId('alert-image-removal-link').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('alert-image-unchanged-link').first()).toHaveAttribute('href', /#imagenes$/);
    await page.goto('/admin/soporte');
    const overdue = page.getByTestId('support-removal').filter({ hasText: code });
    await server(overdue).toBeVisible();
    await checkPage(page, isMobile);

    // --- KORUM la retira desde la ficha de la entidad, con un motivo ---
    await overdue.getByRole('link', { name: 'Ir a sus imágenes' }).click();
    const image = page.getByTestId('entity-image-COVER');
    await server(image).toBeVisible({ timeout: 60_000 });
    await checkPage(page, isMobile);
    await image.getByLabel('Motivo para retirarla').selectOption('FAMILY_REQUEST');
    await image.getByTestId('entity-image-remove-COVER').click();
    await server(page.getByTestId('entity-image-COVER')).toHaveCount(0);
    await expect.poll(async () => (await request.get(src)).status()).toBe(404);
    await family.goto(`/${entity.slug}/iniciativas/${initiativeId}`);
    await server(family.getByRole('heading', { level: 1, name: title })).toBeVisible({ timeout: 45_000 });
    await expect(family.getByTestId('initiative-detail-cover')).toHaveCount(0);

    // --- Y cierra la petición ---
    await page.goto('/admin/soporte');
    await page.getByTestId('support-removal').filter({ hasText: code }).getByTestId('support-removal-done').click();
    await server(page.getByTestId('support-removal').filter({ hasText: code })).toHaveCount(0);
    const stored = await withE2eDb(async (db) => (await db.query(`SELECT "status" FROM "SupportTicket" WHERE "ticketCode" = $1`, [code])).rows[0]);
    expect(stored).toMatchObject({ status: 'RESOLVED' });

    expect(errors).toEqual([]);
    expect(familyErrors).toEqual([]);
    await familyContext.close();
  });
});
