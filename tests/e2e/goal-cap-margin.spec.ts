import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * Sprint 5.18b · QA-FIN10 en el navegador: la meta máxima de una entidad desde su ficha 360º (decisiones 77 y 146), que el Estudio aplica con sus cifras antes de
 * publicar; la tarifa propia que no cubre el cobro de PAYCOMET, que la ficha 360º avisa y el Estudio no deja publicar ni con la gestión dentro ni encima (decisiones
 * 74 y 147); y la meta máxima global del motor de reglas (solo en escritorio, porque cambia datos compartidos, y con un importe que ninguna otra prueba alcanza).
 */

const server = expect.configure({ timeout: 30_000 });
test.describe.configure({ timeout: 240_000 });

/** Quien se da de alta es también Super-Admin: puede abrir la ficha 360º de su propia entidad y su Estudio. Entidad verificada para que el KYB no tape nada. */
async function enterAsSuperadmin(page: Page, isMobile: boolean): Promise<RegisteredEntity & { orgId: string }> {
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  const orgId = await withE2eDb(async (db) => {
    await db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED' WHERE slug = $1`, [entity.slug]);
    return (await db.query<{ id: string }>(`SELECT id FROM "Organization" WHERE slug = $1`, [entity.slug])).rows[0]!.id;
  });
  return { ...entity, orgId };
}

async function newEvent(page: Page, slug: string) {
  await page.goto(`/panel/${slug}/estudio?nueva=taquilla`);
  await server(page.getByLabel('Precio de la entrada (€)')).toBeVisible();
  await page.getByLabel('Título de la iniciativa o del evento').fill('Festival de primavera');
  await page.getByLabel('Descripción').fill('Música y meriendas en el patio para todas las familias.');
}

test('la meta máxima propia de una entidad, desde su ficha 360º, para el Estudio con sus cifras hasta que la meta cabe', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);

  await page.goto(`/admin/entidades/${entity.orgId}`);
  const block = page.getByTestId('block-meta-maxima');
  await server(block).toBeVisible();
  // Sin la suya propia (la prueba del motor de reglas, en escritorio, puede tener puesta a la vez una global de 1.000.000 €).
  await expect(block.getByTestId('goal-cap-status')).toContainText('sin meta máxima propia');
  // Lo imposible se marca junto al campo y no se guarda.
  await block.getByTestId('goal-cap-input').fill('0,5');
  await block.getByTestId('goal-cap-save').click();
  await expect(block.getByTestId('goal-cap-input')).toHaveAttribute('aria-invalid', 'true');
  await expect(block.getByText('Escribe un importe de al menos 1,00 €, o déjalo vacío.')).toBeVisible();
  await block.getByTestId('goal-cap-input').fill('300');
  await block.getByTestId('goal-cap-save').click();
  await server(block.getByTestId('goal-cap-status')).toContainText(/Ahora: 300,00\s€, propia de esta entidad\./);
  // Tras guardar, el foco vuelve al estado del módulo (no se pierde en la página).
  await expect(block.getByTestId('goal-cap-status')).toBeFocused();
  const audit = await withE2eDb((db) => db.query(`SELECT 1 FROM "AuditLog" WHERE "action" = 'organization.goal_cap_updated' AND "organizationId" = $1`, [entity.orgId]));
  expect(audit.rowCount).toBe(1);
  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);

  // El Estudio: 200 entradas de 5 € son 1.000 € de meta, por encima de 300 €. No se publica y lo dice con las dos cifras.
  await newEvent(page, entity.slug);
  // La meta máxima se ve junto a la meta antes de pasarse, y el bloqueo lo dice con las dos cifras.
  await expect(page.getByTestId('studio-goal-cap')).toContainText(/Meta máxima de vuestra entidad: 300,00\s€/);
  await expect(page.getByTestId('studio-blockers')).toContainText(/La meta \(1\.000,00\s€\) pasa de la meta máxima de vuestra entidad \(300,00\s€\)/);
  await expect(page.getByTestId('studio-publish')).toBeDisabled();
  await expectNoSeriousA11yViolations(page);
  // Con 60 entradas la meta es 300 €: ya cabe.
  await page.getByLabel('Aforo máximo').fill('60');
  await expect(page.getByTestId('studio-blockers')).toHaveCount(0);
  await expect(page.getByTestId('studio-publish')).toBeEnabled();
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  expect(errors).toEqual([]);
});

test('una tarifa propia que no cubre PAYCOMET: la ficha 360º lo avisa y el Estudio no publica entradas de 1 €, ni con la gestión dentro ni encima', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "customRules" = true, "ticketFeeFixedCents" = 5, "ticketFeeBps" = 0 WHERE id = $1`, [entity.orgId]));

  await page.goto(`/admin/entidades/${entity.orgId}`);
  await server(page.getByTestId('tariffs-shortfall-ticket')).toContainText('la entidad no puede publicar entradas hasta que se corrija');
  await expect(page.getByTestId('tariffs-shortfall-voucher')).toHaveCount(0);
  await expectNoSeriousA11yViolations(page);

  await newEvent(page, entity.slug);
  await page.getByLabel('Precio de la entrada (€)').fill('1');
  await page.getByLabel('Quién paga los gastos de gestión digital').selectOption('INC');
  const blockers = page.getByTestId('studio-blockers');
  await expect(blockers).toContainText('los Gastos de gestión digital no cubren el coste del cobro de PAYCOMET');
  await expect(page.getByTestId('studio-publish')).toBeDisabled();
  // Con la gestión encima del precio, igual: no lo arregla (decisión 147) y no se ofrece.
  await page.getByLabel('Quién paga los gastos de gestión digital').selectOption('ADD');
  await expect(blockers).toContainText('los Gastos de gestión digital no cubren el coste del cobro de PAYCOMET');
  // La pizarra da lo que falta en positivo y sin IVA (Sprint 5.20a, decisión 164): 1,05 € cobrados cuestan 0,10 € y la gestión de 0,05 € son 0,04 € sin su IVA.
  await expect(page.getByTestId('studio-board')).toContainText(/el cobro de PAYCOMET cuesta 0,06\s€ más que los Gastos de gestión digital sin su IVA/);
  await expect(page.getByTestId('studio-board')).toContainText('Coste de la pasarela (la gestión no lo cubre)');
  await expect(blockers.getByRole('link', { name: 'Escribir a KORUM' })).toHaveAttribute('href', `/panel/${entity.slug}/soporte`);
  await expect(page.getByTestId('studio-publish')).toBeDisabled();
  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  expect(errors).toEqual([]);
});

test('la meta máxima global se fija y se quita desde el motor de reglas, con su auditoría', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Cambia datos compartidos por todas las pruebas: solo en escritorio.');
  const errors = trackConsoleErrors(page);
  await enterAsSuperadmin(page, isMobile);
  try {
    await page.goto('/admin/reglas');
    const block = page.getByTestId('block-meta-maxima');
    await server(block).toBeVisible();
    await expect(block.getByTestId('goal-cap-status')).toHaveText('Ahora: sin límite.');
    // Un importe que ninguna otra prueba alcanza: 1.000.000 €.
    await block.getByTestId('goal-cap-input').fill('1000000');
    await block.getByTestId('goal-cap-save').click();
    await server(block.getByTestId('goal-cap-status')).toHaveText(/Ahora: 1\.000\.000,00\s€\./);
    await block.getByTestId('goal-cap-input').fill('');
    await block.getByTestId('goal-cap-save').click();
    await server(block.getByTestId('goal-cap-status')).toHaveText('Ahora: sin límite.');
    const audit = await withE2eDb((db) => db.query(`SELECT 1 FROM "AuditLog" WHERE "action" = 'rules.goal_cap_updated'`));
    expect(audit.rowCount).toBeGreaterThanOrEqual(2);
    await expectNoSeriousA11yViolations(page);
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
  } finally {
    await withE2eDb((db) => db.query(`UPDATE "GlobalConfig" SET "maxGoalCents" = NULL WHERE "id" = 'GLOBAL'`));
  }
});
