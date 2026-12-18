import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.27b (QA-X02 y QA-X03) · Hitos de la comunidad, sellos del curso y «Comercio amigo desde…» (decisiones 269 y 270), como una persona real en escritorio (1440) y móvil (430),
 * con axe y sin errores de consola. Una entidad nueva no enseña nada; con una mejora conseguida, su portada enseña el último sello, la frase de agradecimiento, «Compartir este
 * logro» y la hoja del curso, sin importes; la memoria del curso recoge los sellos con su fecha; el interruptor de los ajustes los apaga y los vuelve a encender; y un comercio de
 * publicidad con dos años enseña «Comercio amigo desde 2025 · 2.º curso» en su tarjeta, y uno de donación no la enseña.
 */

test.describe.configure({ mode: 'serial', timeout: 300_000 });

const server = expect.configure({ timeout: 30_000 });

/** Una mejora ya conseguida, copiada de una campaña con presupuesto de Cervantes, para la entidad de la prueba y en su curso. */
async function insertAchievedImprovement(slug: string, title: string): Promise<void> {
  await withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'consolidatedAt', 'academicYear', 'beforeFileId', 'afterFileId']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const quoted = copy.map((name) => `"${name}"`).join(', ');
    const fromSource = copy.map((name) => `i."${name}"`).join(', ');
    const walletId = `WLT-ESC-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    await db.query(
      `INSERT INTO "Initiative" (${quoted}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt", "consolidatedAt", "academicYear")
       SELECT ${fromSource}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'GOAL_REACHED'::"InitiativeStatus", 5, 400000, 400000, now() - interval '1 day', now() - interval '1 day',
         CASE WHEN extract(month FROM now()) > 8 OR (extract(month FROM now()) = 8 AND extract(day FROM now()) >= 22) THEN extract(year FROM now())::int || '-' || (extract(year FROM now())::int + 1) ELSE (extract(year FROM now())::int - 1) || '-' || extract(year FROM now())::int END
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1`,
      [walletId, slug, title]
    );
  });
}

/** Dos años de un comercio de publicidad (el primero de 2025 y su renovación) y un comercio que solo dona, para la entidad de la prueba. */
async function insertSponsors(slug: string): Promise<void> {
  await withE2eDb(async (db) => {
    const org = (await db.query(`SELECT id FROM "Organization" WHERE slug = $1`, [slug])).rows[0].id as string;
    const insert = async (name: string, mode: string, paidAt: string, expiresAt: string, renewedFromId: number | null) =>
      Number(
        (
          await db.query(
            `INSERT INTO "Sponsor" ("organizationId", "name", "contactPerson", "phone", "email", "sector", "tierLabel", "amountCents", "feeGeneratedCents", "mode", "cifHmac", "promo", "code", "paidAt", "status", "expiresAt", "renewedFromId")
             VALUES ($1, $2, 'Ana Soler', '600112233', $3, 'Ferretería', 'Plata', 25000, 3750, $4::"SponsorMode", $5, '', '', $6::timestamptz, 'APPROVED'::"SponsorStatus", $7::timestamptz, $8) RETURNING id`,
            [org, name, `${name.replace(/\W/g, '').toLowerCase()}@pruebas.example`, mode, `nif-${name}`, paidAt, expiresAt, renewedFromId]
          )
        ).rows[0].id
      );
    const first = await insert('Ferretería Sol', 'ADVERTISING', '2025-11-05T10:00:00Z', '2026-11-05T10:00:00Z', null);
    await insert('Ferretería Sol', 'ADVERTISING', '2026-11-04T10:00:00Z', '2099-11-04T10:00:00Z', first);
    await insert('Bar Luna', 'DONATION', '2026-11-04T10:00:00Z', '2099-11-04T10:00:00Z', null);
  });
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

test.describe('QA-HIT01 · hitos de la comunidad y sellos del curso', () => {
  test('la portada, la memoria y el interruptor; y la antigüedad del comercio solo en publicidad', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);

    // La portada se genera una vez y se regenera cada minuto: no se visita antes de tener los datos (una entidad sin nada no enseña bloque: lo cubre la integración).
    // --- Con una mejora conseguida, el último sello, el agradecimiento, compartir y la hoja del curso ---
    await insertAchievedImprovement(entity.slug, 'Toldos para el patio');
    await page.goto(`/${entity.slug}`);
    await server(page.getByTestId('milestones')).toBeVisible();
    await expect(page.getByTestId('milestone-latest')).toContainText('¡Primera mejora conseguida!');
    await expect(page.getByTestId('milestones').getByRole('heading', { level: 2, name: 'Lo último que hemos conseguido juntos' })).toBeVisible();
    await expect(page.getByTestId('milestones')).toContainText('lo conseguido es de toda la comunidad');
    await expect(page.getByTestId('milestone-sheet').getByRole('listitem')).toHaveCount(1);
    await expect(page.getByTestId('milestone-sheet')).toContainText('Primera mejora');
    // Sin importes y sin la palabra «familias» en lo nuevo.
    await expect(page.getByTestId('milestones')).not.toContainText(/€|famil/i);
    const share = page.getByTestId('milestone-share');
    await expect(share).toHaveText(/Compartir este logro/);
    await expect(share).toHaveAttribute('href', /^https:\/\/wa\.me\/\?text=/);
    await expect(share).toHaveAttribute('rel', /noopener/);
    await checkPage(page, isMobile);

    // --- Con el teclado: el enlace de compartir se alcanza y tiene foco visible ---
    await share.focus();
    await expect(share).toBeFocused();

    // --- Memoria del curso: los sellos con su fecha ---
    await page.goto(`/panel/${entity.slug}/memoria`);
    const seals = page.getByTestId('report-seals');
    await expect(seals).toBeVisible();
    await expect(seals.getByRole('heading', { level: 2, name: 'Los sellos de este curso' })).toBeVisible();
    await expect(seals).toContainText('Primera mejora');
    await checkPage(page, isMobile);

    // --- Interruptor en los ajustes: apaga, lo dice con palabras, la portada y la memoria dejan de enseñarlos, y vuelve a encender ---
    await page.goto(`/panel/${entity.slug}/ajustes`);
    const switchBox = page.getByTestId('milestones-switch');
    await expect(switchBox).toBeVisible();
    await expect(page.getByTestId('milestones-state')).toContainText('Hitos de la comunidad encendidos');
    await switchBox.getByTestId('milestones-toggle').click();
    await server(page.getByTestId('milestones-state')).toContainText('Hitos de la comunidad apagados');
    await expect(page.getByTestId('milestones-toggle')).toHaveText('Encender los hitos');
    await checkPage(page, isMobile);
    await page.goto(`/panel/${entity.slug}/memoria`);
    await expect(page.getByTestId('report-seals')).toContainText('Los hitos están apagados');
    await page.goto(`/${entity.slug}`);
    await server(page.getByTestId('milestones')).toHaveCount(0);
    await page.goto(`/panel/${entity.slug}/ajustes`);
    await page.getByTestId('milestones-toggle').click();
    await server(page.getByTestId('milestones-state')).toContainText('Hitos de la comunidad encendidos');

    // --- Comercio amigo desde…: solo en publicidad, con su año y su curso ---
    await insertSponsors(entity.slug);
    await page.goto(`/${entity.slug}/comercios`);
    const cards = page.getByTestId('sponsor-card');
    await server(cards.first()).toBeVisible();
    await expect(cards).toHaveCount(1);
    await expect(page.getByTestId('sponsor-tenure')).toHaveText(/Comercio amigo desde 2025 · 2\.º curso/);
    await expect(page.getByTestId('sponsor-card')).not.toContainText(/€/);
    await checkPage(page, isMobile);

    expect(errors).toEqual([]);
  });

  test('en 320 px y con zoom al 200 % la portada con sellos no pierde contenido ni se desborda', async ({ page, isMobile }) => {
    test.skip(isMobile, 'El ancho de 320 px se prueba una sola vez, en el proyecto de escritorio.');
    const entity = await registerEntityAndEnterPanel(page, false);
    await insertAchievedImprovement(entity.slug, 'Toldos para el patio');
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`/${entity.slug}`);
    await server(page.getByTestId('milestones')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' });
    await expect(page.getByTestId('milestone-latest')).toBeVisible();
    await expect(page.getByTestId('milestone-share')).toBeVisible();
    await page.setViewportSize({ width: 720, height: 450 });
    await expectNoHorizontalOverflow(page);
  });
});
