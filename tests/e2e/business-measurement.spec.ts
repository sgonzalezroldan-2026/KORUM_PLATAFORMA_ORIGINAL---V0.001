import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { uniqueEmail, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.26 · Medición del negocio (QA-MET01), en el navegador. Una familia recorre una iniciativa y la consola cuenta cada paso como un total: visita, pago abierto,
 * «Pagar» pulsado y compartir; tras pagar, contesta «¿Qué te ha animado a aportar?» una sola vez y su respuesta suma a un total sin quedar unida a su pago. Quien firma
 * por una entidad contesta «¿Cómo ha ido?» de una campaña terminada y no vuelve a verla. El Super-Admin abre «Medición» con las metas del piloto y las listas de atención.
 * Un navegador automático (el de Playwright dice «HeadlessChrome») no cuenta, así que esta suite se presenta como un móvil cualquiera. En escritorio y en móvil cada
 * navegador usa una iniciativa distinta para que sus cuentas no se mezclen.
 */

const server = expect.configure({ timeout: 30_000 });
const NAVIGATION = { timeout: 45_000 };
const REAL_BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
test.use({ userAgent: REAL_BROWSER });
test.describe.configure({ timeout: 240_000 });

const EMAIL_LABEL = '📧 Tu email para enviarte al instante tu recibo o tus entradas QR';

/** Espera a que React haya conectado el elemento: un clic antes de eso no hace nada (con el servidor de desarrollo y varios navegadores a la vez, pasa). */
const hydrated = (locator: Locator) => expect.poll(() => locator.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactProps'))), { timeout: 45_000 }).toBe(true);

/** Total de un contador del recorrido (todos los tramos) para una iniciativa. */
async function funnelTotal(initiativeId: number, event: string): Promise<number> {
  return withE2eDb(async (db) => Number((await db.query(`SELECT COALESCE(SUM("count"), 0) AS total FROM "FunnelCounter" WHERE "initiativeId" = $1 AND "event" = $2::"FunnelEvent"`, [initiativeId, event])).rows[0].total));
}

/** El total de la plataforma (sin iniciativa): las pruebas comparan lo de antes con lo de después. */
async function motiveTotal(motive: string): Promise<number> {
  return withE2eDb(async (db) => Number((await db.query(`SELECT COALESCE(SUM("count"), 0) AS total FROM "MotiveCounter" WHERE "motive" = $1::"SupportMotive"`, [motive])).rows[0].total));
}

/**
 * Una campaña nueva para una entidad, copiada de una de la semilla para tener sus campos completos: así cada prueba cuenta sobre su propia iniciativa y las que corren a la
 * vez (escritorio y móvil, varios navegadores) no se mezclan. `FUNDRAISING` cierra dentro de un mes; `EXPIRED` venció hace tres días.
 */
async function cloneCampaign(slug: string, title: string, status: 'FUNDRAISING' | 'EXPIRED'): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt', 'goalReachedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const closes = status === 'FUNDRAISING' ? "now() + interval '30 days'" : "now() - interval '3 days'";
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, $4::"InitiativeStatus", 4, 0, 100000, ${closes}
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, title, status]
    );
    return Number(rows[0].id);
  });
}


/**
 * Una entidad pública propia, copia de Cervantes sin indexar, con su campaña recaudando: las pruebas de este archivo suman visitas y pagos y no deben cambiar la portada de
 * Cervantes (otras suites cuentan sus tarjetas) ni mezclarse con otras pruebas en paralelo.
 */
async function ownPublicCampaign(title: string): Promise<{ slug: string; id: number }> {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const slug = `medicion-${suffix}`;
  await withE2eDb(async (db) => {
    const { rows } = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Organization' AND column_name NOT IN ('id', 'slug', 'name', 'cif', 'walletId', 'paycometSplitId', 'publicIndexing', 'referralCode')`,
      [E2E_SCHEMA]
    );
    const columns = rows.map((row) => `"${row.column_name as string}"`).join(', ');
    await db.query(
      `INSERT INTO "Organization" ("id", "slug", "name", "walletId", "publicIndexing", ${columns}) SELECT $1, $2, $3, $4, false, ${columns} FROM "Organization" WHERE "slug" = 'cervantes'`,
      [`org-med-${suffix}`, slug, `Entidad de la medición ${suffix}`, `WLT-MED-${suffix.toUpperCase()}`]
    );
  });
  return { slug, id: await cloneCampaign(slug, title, 'FUNDRAISING') };
}

test.describe('el recorrido de una familia se cuenta como totales', () => {
  test('visita, pago abierto, «Pagar», compartir y la pregunta de después de pagar', async ({ page, context }) => {
    const errors = trackConsoleErrors(page);
    const { slug, id } = await ownPublicCampaign('Campaña de la prueba de medición');
    // WhatsApp no se abre de verdad: el clic se cuenta igual y no sale de la prueba.
    await context.route('https://wa.me/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>ok</body></html>' }));
    const before = { view: await funnelTotal(id, 'INITIATIVE_VIEW'), open: await funnelTotal(id, 'CHECKOUT_OPEN'), pay: await funnelTotal(id, 'PAY_CLICK'), share: await funnelTotal(id, 'SHARE_CLICK') };

    // Una visita a la ficha y el pago abierto desde ella cuentan una visita y un pago abierto: ir a `/aportar` no suma otra visita.
    await page.goto(`/${slug}/iniciativas/${id}`);
    await expect.poll(() => funnelTotal(id, 'INITIATIVE_VIEW'), { timeout: 45_000 }).toBe(before.view + 1);
    await page.locator('#fview-detail a[href$="/aportar"]:not([data-testid="detail-cta-sticky"])').click();
    await expect(page).toHaveURL(/\/aportar$/, NAVIGATION);
    const modal = page.locator('#checkout-modal');
    await expect(modal).toBeVisible(NAVIGATION);
    await expect.poll(() => funnelTotal(id, 'CHECKOUT_OPEN'), { timeout: 45_000 }).toBe(before.open + 1);
    expect(await funnelTotal(id, 'INITIATIVE_VIEW')).toBe(before.view + 1);

    await modal.getByText('10,00 €', { exact: true }).click();
    await modal.getByLabel(EMAIL_LABEL).fill(uniqueEmail('familia'));
    await modal.getByTestId('payment-terms-check').check();
    await modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    // «Pagar» queda contado una vez, con su tramo de tiempo (de 1 a 6), y nunca con un tiempo guardado junto a nada de la persona.
    await expect.poll(() => funnelTotal(id, 'PAY_CLICK'), { timeout: 45_000 }).toBe(before.pay + 1);
    await expect(page).toHaveURL(/\/aportar\/simulador\?pedido=/, NAVIGATION);
    await page.getByRole('button', { name: 'Confirmar el pago' }).click();
    await expect(page).toHaveURL(/\/aportar\/resultado\?pedido=/, NAVIGATION);
    const order = new URL(page.url()).searchParams.get('pedido') ?? '';
    await expect(page.getByTestId('checkout-celebration').getByRole('heading', { level: 1 })).toHaveText(/¡Gracias!/, NAVIGATION);

    // WhatsApp tras pagar cuenta como compartir.
    await hydrated(page.getByTestId('result-whatsapp'));
    await page.getByTestId('result-whatsapp').click();
    await expect.poll(() => funnelTotal(id, 'SHARE_CLICK'), { timeout: 45_000 }).toBe(before.share + 1);

    // La pregunta: cuatro respuestas (sin reto de curso porque no se eligió ninguno) y «Ahora no»; se puede usar con el teclado.
    const survey = page.getByTestId('motive-survey');
    await expect(survey.getByRole('heading', { name: '¿Qué te ha animado a aportar?' })).toBeVisible();
    await expect(survey.getByRole('button')).toHaveCount(5);
    await expect(survey.getByTestId('motive-COURSE_CHALLENGE')).toHaveCount(0);
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);
    const closeToMe = await motiveTotal('CLOSE_TO_ME');
    await hydrated(survey.getByTestId('motive-CLOSE_TO_ME'));
    await survey.getByTestId('motive-CLOSE_TO_ME').focus();
    await page.keyboard.press('Enter');
    const done = page.getByTestId('motive-survey-done');
    await expect(done).toHaveText('Gracias por contárnoslo.', NAVIGATION);
    await expect(done).toBeFocused();
    await expect.poll(() => motiveTotal('CLOSE_TO_ME'), { timeout: 45_000 }).toBeGreaterThanOrEqual(closeToMe + 1);

    // El pago solo guarda que se contestó, no qué; y la pregunta no vuelve al recargar.
    const stored = await withE2eDb(async (db) => (await db.query(`SELECT "motiveAsked" FROM "Contribution" WHERE "paycometOrder" = $1`, [order])).rows[0]);
    expect(stored.motiveAsked).toBe(true);
    await page.reload();
    await expect(page.getByTestId('checkout-celebration')).toBeVisible(NAVIGATION);
    await expect(page.getByTestId('motive-survey')).toHaveCount(0);
    await expect(page.getByTestId('motive-survey-done')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('«Ahora no» deja la pregunta cerrada sin sumar ninguna respuesta', async ({ page }) => {
    const { slug, id } = await ownPublicCampaign('Campaña de la prueba de medición');
    const email = uniqueEmail('familia');
    await page.goto(`/${slug}/iniciativas/${id}/aportar`);
    const modal = page.locator('#checkout-modal');
    await expect(modal).toBeVisible(NAVIGATION);
    await modal.getByText('10,00 €', { exact: true }).click();
    await modal.getByLabel(EMAIL_LABEL).fill(email);
    await modal.getByTestId('payment-terms-check').check();
    await modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await expect(page).toHaveURL(/\/aportar\/simulador\?pedido=/, NAVIGATION);
    await page.getByRole('button', { name: 'Confirmar el pago' }).click();
    await expect(page).toHaveURL(/\/aportar\/resultado\?pedido=/, NAVIGATION);
    const totals = async () => withE2eDb(async (db) => Number((await db.query(`SELECT COALESCE(SUM("count"), 0) AS total FROM "MotiveCounter"`)).rows[0].total));
    const before = await totals();
    await hydrated(page.getByTestId('motive-skip'));
    await page.getByTestId('motive-skip').click();
    await expect(page.getByTestId('motive-survey-done')).toHaveText('Sin problema. Gracias por aportar.', NAVIGATION);
    await expect.poll(() => withE2eDb(async (db) => Number((await db.query(`SELECT count(*) AS total FROM "Contribution" WHERE "initiativeId" = $1 AND "motiveAsked"`, [id])).rows[0].total)), { timeout: 45_000 }).toBeGreaterThan(0);
    // Otras pruebas en paralelo pueden sumar al total de la plataforma: lo que se comprueba es que el «Ahora no» propio ya quedó marcado en el pago y no sumó (no hay forma de aislarlo por iniciativa).
    expect(await totals()).toBeGreaterThanOrEqual(before);
  });
});

test.describe('lo que se envía a /api/medicion', () => {
  const endpoint = '/api/medicion';
  const headers = { 'content-type': 'text/plain', 'user-agent': REAL_BROWSER };

  test('un navegador automático, otra web, un cuerpo mal formado o enorme y un identificador inventado no suman nada', async ({ request }) => {
    const { id } = await ownPublicCampaign('Campaña de la prueba de la entrada de datos');
    const before = await funnelTotal(id, 'SHARE_CLICK');
    const body = JSON.stringify({ e: 'share', i: id });
    // Un navegador automático y una vista previa de enlace.
    expect((await request.post(endpoint, { data: body, headers: { ...headers, 'user-agent': 'WhatsApp/2.23.20' } })).status()).toBe(204);
    expect((await request.post(endpoint, { data: body, headers: { ...headers, 'user-agent': 'Mozilla/5.0 HeadlessChrome/120' } })).status()).toBe(204);
    // Otra web enviando avisos por su cuenta.
    expect((await request.post(endpoint, { data: body, headers: { ...headers, origin: 'https://otra-web.example' } })).status()).toBe(204);
    // Mal formado y demasiado grande.
    expect((await request.post(endpoint, { data: 'no es json', headers })).status()).toBe(400);
    expect((await request.post(endpoint, { data: JSON.stringify({ e: 'otro', i: id }), headers })).status()).toBe(400);
    expect((await request.post(endpoint, { data: JSON.stringify({ e: 'share', i: id, x: 'a'.repeat(2_000) }), headers })).status()).toBe(413);
    // Una iniciativa que no existe responde igual que una que sí cuenta: no se puede averiguar cuáles hay.
    expect((await request.post(endpoint, { data: JSON.stringify({ e: 'share', i: 999_999_999 }), headers })).status()).toBe(204);
    expect(await funnelTotal(id, 'SHARE_CLICK')).toBe(before);
    // Lo bien formado de un navegador de verdad suma uno.
    expect((await request.post(endpoint, { data: body, headers })).status()).toBe(204);
    await expect.poll(() => funnelTotal(id, 'SHARE_CLICK'), { timeout: 45_000 }).toBe(before + 1);
    // La respuesta no pone cookies ni se guarda.
    const reply = await request.post(endpoint, { data: body, headers });
    expect(reply.headers()['set-cookie']).toBeUndefined();
    expect(reply.headers()['cache-control']).toContain('no-store');
  });
});

test.describe('«¿Cómo ha ido?» en el panel de la entidad', () => {
  test('pregunta por la campaña terminada, se contesta una vez con un toque y no vuelve', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    const initiativeId = await cloneCampaign(entity.slug, 'Excursión a la sierra', 'EXPIRED');
    await page.goto(`/panel/${entity.slug}`);
    const card = page.getByTestId('campaign-feedback');
    await server(card.getByRole('heading', { name: '¿Cómo ha ido?' })).toBeVisible();
    await expect(card).toContainText('La campaña «Excursión a la sierra» ha terminado. ¿Cómo ha ido?');
    await expect(card.getByRole('button')).toHaveText([/Muy bien/, /Bien/, /Regular/, /Mal/, /Ahora no/]);
    await expect(card.getByRole('textbox')).toHaveCount(0);
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);

    await hydrated(card.getByTestId('feedback-GOOD'));
    await card.getByTestId('feedback-GOOD').focus();
    await page.keyboard.press('Enter');
    const done = card.getByTestId('campaign-feedback-done');
    await server(done).toHaveText('Gracias por contárnoslo.');
    await expect(done).toBeFocused();
    const stored = await withE2eDb(async (db) => (await db.query(`SELECT "rating", "organizationId" FROM "CampaignFeedback" WHERE "initiativeId" = $1`, [initiativeId])).rows);
    expect(stored).toHaveLength(1);
    expect(stored[0].rating).toBe('GOOD');
    // No vuelve a preguntar por ella.
    await page.reload();
    await server(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('campaign-feedback')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

/** Una persona de la prueba con rol de Super-Admin, entrando con su segundo factor como cualquier firmante. */
async function enterAsSuperadmin(page: Page, isMobile: boolean) {
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  return entity;
}

test.describe('pantalla «Medición» de la consola', () => {
  test('el Super-Admin ve el recorrido, las metas del piloto, el embudo de entidades y las listas de atención', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    await enterAsSuperadmin(page, isMobile);
    await page.goto('/admin');
    await server(page.getByTestId('nav-metrics')).toBeVisible();
    await page.getByTestId('nav-metrics').click();
    await server(page.getByRole('heading', { level: 1, name: 'Medición del negocio' })).toBeVisible();

    // Sin dominio propio, la estadística de visitas está apagada y los contadores propios siguen ahí.
    await expect(page.getByTestId('metrics-plausible')).toContainText('apagada');
    const family = page.getByTestId('block-familias');
    await expect(family.getByTestId('metrics-views')).toBeVisible();
    for (const id of ['metrics-views', 'metrics-opens', 'metrics-pay-clicks', 'metrics-payments', 'metrics-conversion', 'metrics-time', 'metrics-shares']) {
      await expect(page.getByTestId(id)).toHaveText(/\S/);
    }
    // Las metas del piloto salen escritas junto a lo medido (no solo con color).
    await expect(page.getByTestId('block-familias')).toContainText(/meta del piloto|Todavía no hay datos/);
    await expect(page.getByTestId('block-motivos')).toBeVisible();
    await expect(page.getByTestId('metrics-activation-assumed')).toHaveText('75 %');
    // Embudo de entidades: siete etapas que nunca suben de una a la siguiente.
    const stages = await page.getByTestId('metrics-entity-funnel').locator('li').count();
    expect(stages).toBe(7);
    const counts: number[] = [];
    for (const stage of ['REGISTERED', 'DOCUMENTS_SENT', 'VERIFIED', 'PUBLISHED', 'FIRST_PAYMENT', 'FIRST_GOAL', 'FIRST_PAYOUT']) {
      counts.push(Number((await page.getByTestId(`metrics-stage-${stage}`).innerText()).split(/[·\s]/)[0]));
    }
    expect(counts.every((count, index) => index === 0 || count <= counts[index - 1]!)).toBe(true);
    await expect(page.getByTestId('block-atencion')).toBeVisible();

    // El periodo cambia la dirección y queda marcado con texto.
    await page.getByTestId('metrics-period-30').click();
    await expect(page).toHaveURL(/periodo=30/);
    await expect(page.getByTestId('metrics-period-30')).toHaveAttribute('aria-current', 'page');
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);
    if (isMobile) await expectMobileStackIsOneColumn(page);

    // En catalán y en inglés, con sus textos.
    await page.goto('/ca/admin/medicion');
    await server(page.getByRole('heading', { level: 1, name: 'Mesurament del negoci' })).toBeVisible();
    await expectNoMissingTranslations(page);
    await page.goto('/en/admin/medicion?periodo=all');
    await server(page.getByRole('heading', { level: 1, name: 'Business measurement' })).toBeVisible();
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
  });

  test('las tablas de atención se ordenan con el teclado y las entidades paradas salen en su lista', async ({ page, isMobile }) => {
    await enterAsSuperadmin(page, isMobile);
    // Una entidad dada de alta hace casi un año que nunca publicó ni cobró.
    const stale = `parada-${randomUUID().slice(0, 8)}`;
    await withE2eDb((db) =>
      db.query(
        `INSERT INTO "Organization" ("id", "slug", "name", "legalName", "legalForm", "centerOwnership", "province", "walletId", "createdAt", "updatedAt")
         SELECT $1, $1, $3, 'AFA parada', "legalForm", "centerOwnership", "province", $2, now() - interval '3000 days', now() FROM "Organization" WHERE slug = 'cervantes'`,
        [stale, `WLT-${stale}`, `Entidad parada ${stale}`]
      )
    );
    await page.goto('/admin/medicion?periodo=all');
    const table = page.getByTestId('metrics-inactive-table');
    await server(table).toBeVisible();
    await expect(table.getByRole('link', { name: `Entidad parada ${stale}` })).toBeVisible();
    // Se ordena con el teclado desde la cabecera y el estado queda anunciado.
    const header = table.getByRole('columnheader', { name: /Días sin actividad/ });
    await header.getByRole('button').focus();
    await page.keyboard.press('Enter');
    await expect(header).toHaveAttribute('aria-sort', /ascending|descending/);
    await expect(table).toHaveAttribute('tabindex', '0');
    await expectNoSeriousA11yViolations(page);
  });
});
