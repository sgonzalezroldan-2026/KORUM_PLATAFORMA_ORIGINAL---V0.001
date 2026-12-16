import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * QA-FIN14 · Sprint 5.18a3 · Revisión de las campañas al 0 % por el Super-Admin, como una persona real: la entidad prepara una excursión desde su plantilla, ve la
 * sección «¿A qué va el dinero?» con lo que falta, la declara, adjunta un justificante y la envía con el compromiso; queda en revisión, sin poder editarse. El
 * Super-Admin la ve en la franja de la portada y en su bandeja, con lo declarado y el justificante, y la aprueba; la ficha pública lleva el sello. Accesible,
 * sin desbordes, a 1440 y 430 px y sin errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const NAVIGATION = { timeout: 45_000 };
test.describe.configure({ timeout: 300_000 });

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

const isoDay = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

test('QA-FIN14 · excursión al 0 %: destino declarado, justificante, revisión, aprobación del Super-Admin y sello en la ficha', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED' WHERE slug = $1`, [entity.slug]));

  // --- La plantilla de excursión es de una categoría al 0 %: aparece la sección del destino y el botón dice que pasa por revisión ---
  await page.goto(`/panel/${entity.slug}/estudio?nueva=presupuesto&plantilla=trip`);
  await server(page.getByTestId('studio-exempt')).toBeVisible(NAVIGATION);
  await page.getByLabel('Presupuesto del proveedor (€)').fill('900');
  await expect(page.getByTestId('studio-badge')).toContainText('Categoría al 0 % de comisión');
  await expect(page.getByTestId('studio-publish')).toContainText('Enviar a revisión y publicar');
  await expect(page.getByTestId('studio-blockers')).toContainText('Elegid el destino del dinero');
  await expect(page.getByTestId('exempt-evidence')).toContainText('Guardad el borrador para poder adjuntarlo');

  // --- Declara el destino; guarda y adjunta el presupuesto del albergue ---
  await page.getByTestId('exempt-purpose-type').selectOption('TRIP_OR_CAMP');
  await page.getByTestId('exempt-payee').fill('Albergue Sierra Azul');
  await page.getByTestId('exempt-activity').fill(isoDay(45));
  await expect(page.getByTestId('studio-blockers')).toHaveCount(0);
  await page.getByTestId('studio-save').click();
  await expect(page).toHaveURL(/\/estudio\?iniciativa=\d+$/, NAVIGATION);
  const initiativeId = Number(new URL(page.url()).searchParams.get('iniciativa'));
  // El Estudio se vuelve a montar con la campaña ya guardada: se adjunta después, como haría una persona al ver el campo.
  await expect(page.getByTestId('studio-syncing')).toHaveCount(0, NAVIGATION);
  await page.waitForLoadState('load');
  await server(page.getByTestId('exempt-evidence-file')).toBeVisible();
  await page.getByTestId('exempt-evidence-file').setInputFiles({ name: 'presupuesto-albergue.pdf', mimeType: 'application/pdf', buffer: TINY_PDF });
  await page.getByTestId('exempt-evidence-upload').click();
  await server(page.getByTestId('exempt-evidence-open')).toBeVisible();
  await expect(page.getByTestId('exempt-purpose-type')).toHaveValue('TRIP_OR_CAMP');
  await checkPage(page, isMobile);

  // --- Enviar a revisión pide el compromiso ---
  await page.getByTestId('studio-publish').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeFocused();
  await expect(dialog).toContainText('revisión de KORUM');
  await expect(page.getByTestId('studio-confirm-publish')).toBeDisabled();
  await page.getByTestId('exempt-commitment-check').check();
  // Sprint 5.18 (decisión 87): las condiciones económicas se aceptan con su casilla antes de publicar.
  await page.getByTestId('tariff-acceptance-check').check();
  await page.getByTestId('studio-confirm-publish').click();
  await server(page.getByTestId('studio-submitted')).toBeVisible(NAVIGATION);
  await expect(page).toHaveURL(new RegExp(`/estudio\\?iniciativa=${initiativeId}&enviada=1$`));
  await expect(page.getByTestId('exempt-review-pending')).toContainText('En revisión por KORUM');
  await expect(page.getByTestId('studio-publish')).toHaveCount(0);
  await expect(page.getByLabel('Título de la iniciativa o del evento')).toBeDisabled();
  await expect(page.getByTestId('exempt-declared')).toContainText('Albergue Sierra Azul');
  await checkPage(page, isMobile);

  // --- El cuadro de mandos lo dice en la tarjeta ---
  await page.goto(`/panel/${entity.slug}`);
  await server(page.getByTestId(`exempt-review-${initiativeId}`)).toContainText('En revisión por KORUM');

  // --- El Super-Admin: franja en la portada, bandeja con lo declarado y el justificante, y aprobación ---
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  await page.goto('/admin');
  await server(page.getByTestId('exempt-reviews-banner')).toBeVisible(NAVIGATION);
  await page.getByTestId('exempt-reviews-banner').getByRole('link', { name: /^Revisar las? campañas?$/ }).click();
  await server(page.getByRole('heading', { level: 1, name: 'Campañas al 0 % por revisar' })).toBeVisible(NAVIGATION);
  const reviewId = (await withE2eDb((db) => db.query<{ id: number }>(`SELECT id FROM "ExemptCampaignReview" WHERE "initiativeId" = $1 AND status = 'PENDING'`, [initiativeId]))).rows[0]!.id;
  const card = page.getByTestId(`exempt-review-${reviewId}`);
  await expect(card).toContainText('Albergue Sierra Azul');
  await expect(card).toContainText('Con justificante');
  await expect(card.getByTestId(`exempt-evidence-${reviewId}`)).toHaveAttribute('href', new RegExp(`/api/panel/campana-justificante/[a-z0-9]+\\?orgSlug=${entity.slug}$`));
  await checkPage(page, isMobile);

  // Rechazar sin explicar lo suficiente se avisa junto al campo, sin enviar nada.
  await card.getByTestId(`exempt-reject-${reviewId}`).check();
  await card.getByTestId(`exempt-submit-${reviewId}`).click();
  await expect(card.getByRole('alert').first()).toBeVisible();
  await card.getByTestId(`exempt-approve-${reviewId}`).check();
  await card.getByTestId(`exempt-note-${reviewId}`).fill('Todo en orden. ¡Buen viaje!');
  await card.getByTestId(`exempt-submit-${reviewId}`).click();
  await server(card).toHaveCount(0, NAVIGATION);
  const status = (await withE2eDb((db) => db.query<{ status: string }>(`SELECT status FROM "Initiative" WHERE id = $1`, [initiativeId]))).rows[0]!.status;
  expect(status).toBe('FUNDRAISING');

  // --- En el Estudio, aprobada: lo declarado, sin poder cambiarlo, y el sello (accesible: hallazgo de la revisión de experiencia) ---
  await page.goto(`/panel/${entity.slug}/estudio?iniciativa=${initiativeId}`);
  await server(page.getByTestId('exempt-review-sealed')).toBeVisible(NAVIGATION);
  await expect(page.getByTestId('exempt-declared')).toContainText('Albergue Sierra Azul');
  await checkPage(page, isMobile);

  // --- La ficha pública lleva el sello ---
  await page.goto(`/${entity.slug}/iniciativas/${initiativeId}`);
  await server(page.getByTestId('detail-social-reviewed')).toContainText('Causa solidaria revisada por KORUM', NAVIGATION);
  await expect(page.getByTestId('detail-social-reviewed-note')).toContainText('De la iniciativa y de su dinero responde la entidad');
  await checkPage(page, isMobile);

  expect(errors).toEqual([]);
});
