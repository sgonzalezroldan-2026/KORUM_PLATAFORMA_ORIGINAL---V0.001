import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * QA-PRD03 · Memoria del curso y recomendación entre entidades (Sprint 5.25c, R-24 y R-25), como una persona real. La semilla trae los logros de Cervantes (iniciativas
 * 3 y 4); las entidades nuevas se dan de alta por la interfaz. La recomendación no mueve dinero.
 */

test.describe.configure({ mode: 'serial', timeout: 300_000 });

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });
const PNG_PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function cervantesCode(): Promise<string> {
  return withE2eDb(async (db) => (await db.query(`SELECT "referralCode" FROM "Organization" WHERE id = 'CERVANTES'`)).rows[0].referralCode as string);
}

async function stubImages(page: Page) {
  await page.route('**/api/files/public/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_PIXEL }));
}

test.describe('QA-PRD03 · página «Así lo consiguió» y pie de la portada', () => {
  test('el pie de la portada lleva el código y el alta llega con él puesto; el logro tiene su propia página, accesible y en tres idiomas', async ({ page }) => {
    await stubImages(page);
    const errors = trackConsoleErrors(page);
    const code = await cervantesCode();
    expect(code).toMatch(/^REC-[A-Z0-9]{6}$/);

    // La portada y la página del logro se guardan en caché un minuto (y en local puede quedar la de otra ejecución, con otra base): se espera a la regenerada.
    const line = page.getByTestId('recommend-line');
    await expect(async () => {
      await page.goto('/cervantes');
      await expect(line).toHaveAttribute('href', `/registro-comunidad?recomienda=${code}`, { timeout: 2_000 });
    }).toPass({ timeout: 150_000, intervals: [3_000, 10_000] });
    await expect(line).toHaveText('¿Lo quieres en tu colegio o club?');
    await line.click();
    await expect(page).toHaveURL(new RegExp(`/registro-comunidad\\?recomienda=${code}$`), NAVIGATION);
    await expect(page.getByLabel(/¿Os ha recomendado otra entidad\?/)).toHaveValue(code);

    await page.goto('/cervantes/logros');
    await page.getByRole('link', { name: 'Así lo consiguieron' }).first().click();
    await expect(page).toHaveURL(/\/cervantes\/logros\/\d+$/, NAVIGATION);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Así lo consiguió CEIP Cervantes');
    await expect(page.getByTestId('achievement-story')).toContainText('Logro conseguido');
    await expect(async () => {
      await page.reload();
      await expect(page.getByRole('link', { name: 'Dad de alta vuestra entidad' })).toHaveAttribute('href', `/registro-comunidad?recomienda=${code}`, { timeout: 2_000 });
    }).toPass({ timeout: 150_000, intervals: [3_000, 10_000] });
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /\/cervantes\/logros\/\d+$/);
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);

    const path = new URL(page.url()).pathname;
    for (const [prefix, heading] of [['/ca', 'Així ho va aconseguir CEIP Cervantes'], ['/en', 'How CEIP Cervantes did it']] as const) {
      await page.goto(`${prefix}${path}`);
      await expect(page.locator('html')).toHaveAttribute('lang', prefix.slice(1));
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
      await expectNoMissingTranslations(page);
    }
    expect(errors).toEqual([]);
  });

  test('un logro que no existe, sin cerrar o de otra entidad es un 404 de verdad', async ({ request }) => {
    const other = await withE2eDb(async (db) => (await db.query(`SELECT o.slug FROM "Organization" o WHERE o.id <> 'CERVANTES' AND o."publicIndexing" IS NOT NULL ORDER BY o.slug LIMIT 1`)).rows[0].slug as string);
    const fundraising = await withE2eDb(async (db) => (await db.query(`SELECT id FROM "Initiative" WHERE "organizationId" = 'CERVANTES' AND status = 'FUNDRAISING' ORDER BY id LIMIT 1`)).rows[0].id as number);
    const paths = [`/cervantes/logros/${fundraising}`, '/cervantes/logros/999999', '/cervantes/logros/abc', `/${other}/logros/4`, '/no-existe/logros/4'];
    for (const path of paths) {
      const response = await request.get(path, { timeout: 60_000 });
      expect(response.status(), path).toBe(404);
    }
  });
});

test.describe('QA-PRD03 · recomendar desde el panel y memoria del curso', () => {
  test('una entidad nueva ve su código, no puede recomendarse a sí misma, anota quién la recomendó y su memoria sale en PDF sin nombres si se pide', async ({ page }, testInfo) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, testInfo.project.name === 'mobile');
    const orgRow = () => withE2eDb(async (db) => (await db.query(`SELECT id, "referralCode" FROM "Organization" WHERE slug = $1`, [entity.slug])).rows[0] as { id: string; referralCode: string });
    const own = await orgRow();

    await page.goto(`/panel/${entity.slug}/ajustes#recomendar`);
    await expect(page.getByTestId('referral-code')).toHaveText(own.referralCode);
    await expect(page.getByTestId('recommend-card').getByRole('textbox')).toHaveValue(new RegExp(`recomienda=${own.referralCode}`));

    const form = page.getByTestId('referrer-form');
    const field = form.getByLabel('¿Os ha recomendado otra entidad?');
    await field.fill(own.referralCode);
    await form.getByRole('button', { name: 'Anotar quién nos recomendó' }).click();
    await server(form.getByRole('alert')).toContainText('Ese es vuestro propio código.');
    await field.fill(await cervantesCode());
    await form.getByRole('button', { name: 'Anotar quién nos recomendó' }).click();
    await server(page.getByTestId('referred-by')).toContainText('CEIP Cervantes');
    await expect(page.getByTestId('referrer-form')).toHaveCount(0);
    const referral = await withE2eDb(async (db) => (await db.query(`SELECT "referrerOrganizationId", source FROM "EntityReferral" WHERE "referredOrganizationId" = $1`, [own.id])).rows);
    expect(referral).toEqual([{ referrerOrganizationId: 'CERVANTES', source: 'SETTINGS' }]);
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);

    await page.goto(`/panel/${entity.slug}/memoria`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Memoria del curso');
    await expect(page.getByText('Este curso todavía no hay retos conseguidos.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Cambiar quién firma' })).toHaveAttribute('href', `/panel/${entity.slug}/ajustes#equipo`);
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);

    const checkbox = page.getByRole('checkbox', { name: 'Incluir los nombres de quienes firman' });
    await expect(checkbox).toBeChecked();
    const download = page.getByRole('link', { name: 'Descargar PDF' });
    const pdfText = async (names: '0' | '1') => {
      await expect(download).toHaveAttribute('href', new RegExp(`nombres=${names}$`));
      const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
      expect(file.suggestedFilename()).toMatch(/^memoria-[\d-]+\.pdf$/);
      const text = fs.readFileSync((await file.path())!).toString('latin1');
      expect(text.startsWith('%PDF-')).toBe(true);
      // Una sola hoja, para la asamblea.
      expect((text.match(/\/Type \/Page\b/g) ?? []).length).toBe(1);
      return text;
    };
    expect(await pdfText('1')).toContain('Carla Puig');
    await checkbox.uncheck();
    expect(await pdfText('0')).not.toContain('Carla Puig');

    const downloads = await withE2eDb(async (db) => (await db.query(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "organizationId" = $1 AND action = 'organization.course_report_downloaded'`, [own.id])).rows[0].n as number);
    expect(downloads).toBe(2);

    expect(errors).toEqual([]);
  });
});
