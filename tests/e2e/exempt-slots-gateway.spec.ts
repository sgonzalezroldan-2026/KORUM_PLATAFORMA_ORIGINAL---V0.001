import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * QA-FIN15 y QA-FIN16 · Sprint 5.20a2 en el navegador, como una persona real: el Estudio dice cuántas campañas al 0 % le quedan a la entidad este curso y que la
 * pasarela de pago se aplica siempre (con su IVA), y sin plazas pasa la campaña a la comisión de su tramo; la ficha 360º cambia el tope de campañas al 0 % y el
 * coste de PAYCOMET de la entidad (que se avisa como un cambio de tarifas); y el pop-up de una campaña deja al Super-Admin poner «KORUM cubre la pasarela» con
 * su explicación. Accesible, sin desbordes, a 1440 y 430 px y sin errores de consola. Ninguna prueba cambia el tope global: lo comparten las demás.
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

/** Quien se da de alta es también Super-Admin (con su segundo factor recién pasado), con su entidad verificada para que el KYB no tape nada. */
async function enterAsSuperadmin(page: Page, isMobile: boolean): Promise<RegisteredEntity & { orgId: string }> {
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  const orgId = await withE2eDb(async (db) => {
    await db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED' WHERE slug = $1`, [entity.slug]);
    return (await db.query<{ id: string }>(`SELECT id FROM "Organization" WHERE slug = $1`, [entity.slug])).rows[0]!.id;
  });
  return { ...entity, orgId };
}

/** Copia de la campaña 1 de la semilla, recaudando, en la entidad de la prueba: sin cobros ni liquidación, para no tocar lo que leen las demás pruebas. */
async function cloneBudgetCampaign(orgId: string): Promise<{ id: number; title: string }> {
  const title = `E2E Pasarela ${randomUUID().slice(0, 8)}`;
  return withE2eDb(async (db) => {
    const columns = (
      await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'Initiative' AND column_name NOT IN ('id', 'walletEscrowId', 'gateCode', 'paycometEscrowOrderId')`
      )
    ).rows.map((row) => `"${row.column_name}"`);
    const created = await db.query<{ id: number }>(
      `INSERT INTO "Initiative" ("walletEscrowId", ${columns.join(', ')}) SELECT $1, ${columns.join(', ')} FROM "Initiative" WHERE "id" = 1 RETURNING "id"`,
      [`WLT-ESC-${randomUUID().slice(0, 8).toUpperCase()}`]
    );
    const id = created.rows[0]!.id;
    await db.query(`UPDATE "Initiative" SET "title" = $2, "organizationId" = $3, "status" = 'FUNDRAISING', "raisedCents" = 0, "closesAt" = now() + interval '30 days' WHERE "id" = $1`, [id, title, orgId]);
    return { id, title };
  });
}

test('QA-FIN15 · el Estudio dice las campañas al 0 % que quedan y que la pasarela se aplica siempre; sin plazas, la campaña va con la comisión de su tramo', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  // Tope propio de 1, para no depender del global que comparten las demás pruebas.
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "exemptCampaignsPerYear" = 1 WHERE slug = $1`, [entity.slug]));

  await page.goto(`/panel/${entity.slug}/estudio?nueva=presupuesto&plantilla=trip`);
  await server(page.getByTestId('studio-exempt')).toBeVisible(NAVIGATION);
  await page.getByLabel('Presupuesto del proveedor (€)').fill('690');
  await expect(page.getByTestId('studio-badge')).toContainText('Categoría al 0 % de comisión');
  await expect(page.getByTestId('studio-exempt-slots-left')).toContainText('Os queda 1 campaña al 0 % este curso (de 1), contando esta.');
  await expect(page.getByTestId('studio-exempt-slots-left')).toContainText('la pasarela de pago se aplica siempre');
  await expect(page.getByTestId('studio-exempt-gateway-note')).toContainText('El coste de la pasarela de pago (PAYCOMET), con su IVA, se aplica siempre');
  await expect(page.getByTestId('studio-gateway-formula')).toContainText('de IVA (21');
  const exemptGoal = await page.getByTestId('studio-goal').textContent();
  await checkPage(page, isMobile);

  // Sin plazas (otra campaña al 0 % ya la ocupa este curso): la misma excursión se calcula con la comisión de su tramo, sin revisión.
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "exemptCampaignsPerYear" = 0 WHERE slug = $1`, [entity.slug]));
  await page.reload();
  // Sin plaza la categoría ya no va al 0 %: la sección del destino no aparece (no hay revisión que la pida).
  await server(page.getByLabel('Presupuesto del proveedor (€)')).toBeVisible(NAVIGATION);
  await page.getByLabel('Presupuesto del proveedor (€)').fill('690');
  await expect(page.getByTestId('studio-exempt-slots-exhausted')).toContainText('Vuestra entidad no tiene campañas al 0 % este curso.');
  await expect(page.getByTestId('studio-exempt-slots-exhausted')).toContainText('con la comisión de su tramo');
  await expect(page.getByTestId('studio-exempt-slots-exhausted')).toContainText('la pasarela de pago se aplica siempre');
  await expect(page.getByTestId('studio-badge')).not.toContainText('Categoría al 0 % de comisión');
  await expect(page.getByTestId('studio-publish')).not.toContainText('Enviar a revisión');
  await expect(page.getByTestId('studio-goal')).not.toHaveText(exemptGoal ?? '');
  await checkPage(page, isMobile);
  expect(errors).toEqual([]);
});

test('QA-FIN15 y QA-FIN16 · la ficha 360º cambia el tope de campañas al 0 % y el coste de PAYCOMET de la entidad, con su aviso', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  await page.goto(`/admin/entidades/${entity.orgId}`);

  const slots = page.getByTestId('block-campanas-al-0');
  await server(slots).toBeVisible(NAVIGATION);
  await expect(slots.getByTestId('exempt-slots-status')).toContainText('sin tope propio');
  await slots.getByTestId('exempt-slots-input').fill('1,5');
  await slots.getByTestId('exempt-slots-save').click();
  await expect(slots.getByTestId('exempt-slots-input')).toHaveAttribute('aria-invalid', 'true');
  await slots.getByTestId('exempt-slots-input').fill('2');
  await slots.getByTestId('exempt-slots-save').click();
  await server(slots.getByTestId('exempt-slots-status')).toContainText('la entidad tiene su propio tope');

  const gateway = page.getByTestId('block-pasarela');
  await expect(gateway.getByTestId('gateway-rates-status')).toContainText('sin coste propio');
  await gateway.getByTestId('gateway-rates-pct').fill('1,5');
  await gateway.getByTestId('gateway-rates-save').click();
  await expect(gateway.getByTestId('gateway-rates-fixed')).toHaveAttribute('aria-invalid', 'true');
  await gateway.getByTestId('gateway-rates-fixed').fill('0,12');
  await gateway.getByTestId('gateway-rates-save').click();
  await server(gateway.getByTestId('gateway-rates-status')).toContainText('la entidad tiene su propio coste');
  await expect(gateway.getByTestId('gateway-rates-status')).toContainText(/1,5\s%\s\+\s0,12\s€/);
  await checkPage(page, isMobile);

  const saved = await withE2eDb((db) =>
    db.query<{ exemptCampaignsPerYear: number; gatewayPctBps: number; gatewayFixedCents: number; audits: string }>(
      `SELECT o."exemptCampaignsPerYear", o."gatewayPctBps", o."gatewayFixedCents", (SELECT count(*) FROM "AuditLog" a WHERE a."organizationId" = o.id AND a."action" IN ('organization.exempt_slots_updated', 'organization.gateway_rates_updated'))::text AS audits FROM "Organization" o WHERE o.id = $1`,
      [entity.orgId]
    )
  );
  expect(saved.rows[0]).toMatchObject({ exemptCampaignsPerYear: 2, gatewayPctBps: 150, gatewayFixedCents: 12 });
  // Los dos cambios quedan en la auditoría. El aviso «tariff.changed» va a quienes firman (aquí solo el Super-Admin, que no se avisa a sí mismo): lo comprueba la integración.
  expect(Number(saved.rows[0]!.audits)).toBe(2);
  expect(errors).toEqual([]);
});

test('QA-FIN16 · «KORUM cubre la pasarela» desde el pop-up de la campaña, con su explicación: la meta no cambia y queda en la auditoría con su motivo', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  const campaign = await cloneBudgetCampaign(entity.orgId);
  await page.goto('/admin');
  const row = page.getByTestId('bi-global').locator('tbody tr', { hasText: campaign.title });
  await server(row).toBeVisible(NAVIGATION);
  await row.getByTestId('open-popup').click();
  const popup = page.getByTestId('initiative-popup');
  const panel = popup.getByTestId('gateway-cover-panel');
  await server(panel).toBeVisible();
  await expect(panel.getByTestId('gateway-cover-status')).toContainText('se retienen al liquidar, como se publicó');

  // Sin explicación suficiente no se guarda, y lo dice junto al campo.
  await panel.getByTestId('gateway-cover-note').fill('Corta');
  await panel.getByTestId('gateway-cover-toggle').click();
  await expect(panel.getByTestId('gateway-cover-problem')).toContainText('Escribe una explicación de 20 a 2000 caracteres');
  // El error queda asociado al campo (Regla 03 §8): el lector de pantalla lo lee al volver a la explicación.
  const problemId = await panel.getByTestId('gateway-cover-problem').getAttribute('id');
  expect(problemId).toBeTruthy();
  expect((await panel.getByTestId('gateway-cover-note').getAttribute('aria-describedby'))?.split(' ')).toContain(problemId);
  await expect(panel.getByTestId('gateway-cover-note')).toHaveAttribute('aria-invalid', 'true');
  // Al corregir la explicación, el aviso se quita sin esperar al siguiente envío.
  await panel.getByTestId('gateway-cover-note').fill('Campaña solidaria de arranque: KORUM asume la pasarela de pago.');
  await expect(panel.getByTestId('gateway-cover-problem')).toHaveCount(0);
  await expect(panel.getByTestId('gateway-cover-note')).toHaveAttribute('aria-invalid', 'false');
  await panel.getByTestId('gateway-cover-note').fill('Campaña solidaria de arranque: KORUM asume la pasarela de pago.');
  await panel.getByTestId('gateway-cover-toggle').click();
  await server(popup.getByTestId('gateway-cover-status')).toContainText('KORUM cubre la pasarela de esta campaña desde el');
  await expect(popup.getByTestId('gateway-cover-toggle')).toContainText('Dejar de cubrir la pasarela');
  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);

  const stored = await withE2eDb((db) =>
    db.query<{ absorbsGatewayCostByKorum: boolean; goalCents: number; original: number; notices: string; note: string | null }>(
      `SELECT i."absorbsGatewayCostByKorum", i."goalCents", (SELECT "goalCents" FROM "Initiative" WHERE id = 1) AS original,
              (SELECT count(*) FROM "AuditLog" a WHERE a."targetId" = i.id::text AND a."action" = 'initiative.gateway_covered')::text AS notices,
              (SELECT a."metadataJson"->>'note' FROM "AuditLog" a WHERE a."targetId" = i.id::text AND a."action" = 'initiative.gateway_cover_internal') AS note
         FROM "Initiative" i WHERE i.id = $1`,
      [campaign.id]
    )
  );
  expect(stored.rows[0]).toMatchObject({ absorbsGatewayCostByKorum: true });
  expect(stored.rows[0]!.goalCents).toBe(stored.rows[0]!.original);
  // El aviso por email a quienes firman lo prueba la integración: aquí la única persona firmante es la propia Super-Admin, que no se avisa a sí misma.
  expect(Number(stored.rows[0]!.notices)).toBe(1);
  expect(stored.rows[0]!.note).toBe('Campaña solidaria de arranque: KORUM asume la pasarela de pago.');
  expect(errors).toEqual([]);
});
