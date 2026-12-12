import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { cloneLossMakingEvent } from './negative-return-support';
import { registerEntityAndEnterPanel, type RegisteredEntity } from './panel-support';

/**
 * Sprint 5.2 · Pop-up ejecutivo, Auto-Impulso y ficha 360º (QA-A02, QA-A03). El Super-Admin abre la ficha de una iniciativa desde las tablas (enlace público,
 * comercios, análisis, Auto-Impulso que se arma en silencio y se aplica al cerrar desde el Sprint 5.21, y corrección de tarifas), entra en la ficha 360º de una entidad (titular, KYB, firmas,
 * tarifas, categorías, facturas, 6 fuentes y tabla ordenable), revisa y decide los documentos del titular y vuelve a poner en cola los emails fallidos.
 * El Auto-Impulso se arma sobre una copia de una campaña de la semilla (no sobre la semilla: otras pruebas leen sus cifras).
 */

const server = expect.configure({ timeout: 30_000 });
test.describe.configure({ timeout: 240_000 });

async function enterAsSuperadmin(page: Page, isMobile: boolean): Promise<RegisteredEntity> {
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  return entity;
}

/**
 * Una factura completa de KORUM a la entidad recién creada (Sprint 5.20b), con su línea, para descargarla desde la ficha 360º. Va en una serie propia de la
 * prueba y ya aceptada, para no tocar la numeración de las facturas de verdad ni que la recoja la tarea de envío. Devuelve su número.
 */
async function seedEntityInvoice(slug: string): Promise<string> {
  const invoiceNumber = `E2E-360-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
  await withE2eDb(async (db) => {
    const invoice = await db.query<{ id: number }>(
      `INSERT INTO "Invoice" ("invoiceNumber", "series", "invoiceType", "organizationId", "recipientName", "recipientAddress", "concept", "baseAmountCents", "taxAmountCents", "totalAmountCents", "verifactuHash", "verifactuQrUrl", "verifactuStatus", "verifactuEnvironment")
       SELECT $1, 'E2E', 'F1', o.id, o."legalName", 'Calle Mayor 1, 08201 Sabadell', 'Liquidación de una campaña', 826, 174, 1000, $2, 'https://verifactu.example/360', 'ACCEPTED', 'TEST' FROM "Organization" o WHERE o.slug = $3 RETURNING id`,
      [invoiceNumber, randomUUID().replace(/-/g, '').repeat(2), slug]
    );
    await db.query(`INSERT INTO "InvoiceLine" ("invoiceId", "position", "kind", "baseAmountCents", "taxRateBps", "taxAmountCents", "totalAmountCents") VALUES ($1, 1, 'BRACKET_FEE', 826, 2100, 174, 1000)`, [invoice.rows[0]!.id]);
  });
  return invoiceNumber;
}

/**
 * Copia de la iniciativa 1 de la semilla como campaña recaudando (por defecto faltan 150 €): la copia no tiene cobros ni asientos, así que el Auto-Impulso se prueba
 * entera sin alterar lo que leen las demás pruebas, y **pasa a la entidad recién creada por la propia prueba** (`ownerSlug`): una copia en una entidad de la
 * semilla (Cervantes…) añadiría tarjetas y logros a su portada y comercios con campaña a las pruebas de familias y comercios. Devuelve su identificador,
 * su título (único) y la entidad.
 */
async function cloneCampaign(ownerSlug: string, raisedCents = 85_000): Promise<{ id: number; title: string; slug: string }> {
  const title = `E2E Auto-Impulso ${randomUUID().slice(0, 8)}`;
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
    await db.query(
      `UPDATE "Initiative" SET "title" = $2, "organizationId" = (SELECT "id" FROM "Organization" WHERE "slug" = $3), "status" = 'FUNDRAISING', "goalCents" = 100000, "raisedCents" = $4, "closesAt" = now() + interval '30 days', "absorbsGatewayCostByKorum" = false, "stepIndex" = 2 WHERE "id" = $1`,
      [id, title, ownerSlug, raisedCents]
    );
    const { rows } = await db.query<{ slug: string }>(`SELECT o."slug" FROM "Organization" o JOIN "Initiative" i ON i."organizationId" = o."id" WHERE i."id" = $1`, [id]);
    return { id, title, slug: rows[0]!.slug };
  });
}

/** Pasa la tarea del cierre de campañas hasta ver el estado esperado: escritorio y móvil comparten el servidor y una llamada puede volver mientras otra trabaja. */
async function expireUntil(request: APIRequestContext, done: () => Promise<boolean>) {
  await expect
    .poll(
      async () => {
        await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'CAMPAIGN_EXPIRY'::"JobType", '{}', now(), now())`, [`CAMPAIGN_EXPIRY:e2e-${randomUUID()}`]));
        const response = await request.get('/api/cron/campaign-expiry', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
        expect(response.status()).toBe(200);
        return done();
      },
      { timeout: 120_000, intervals: [500, 2_000, 5_000] }
    )
    .toBe(true);
}

async function openPopup(page: Page, title: string) {
  const row = page.getByTestId('bi-global').locator('tbody tr', { hasText: title });
  await server(row).toBeVisible();
  await row.getByTestId('open-popup').click();
  const popup = page.getByTestId('initiative-popup');
  await server(popup.getByRole('heading', { level: 2, name: title })).toBeVisible();
  return popup;
}

test('el pop-up de una iniciativa enseña enlace público, comercios y análisis, ofrece armar el Auto-Impulso sin armar nada hasta confirmar y se cierra con Escape', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  const campaign = await cloneCampaign(entity.slug);
  await page.goto('/admin');
  await server(page.getByTestId('bi-global')).toBeVisible();

  const popup = await openPopup(page, campaign.title);
  await expect(popup.getByTestId('popup-summary')).toContainText('WLT-ESC-');
  await expect(popup.getByTestId('popup-link')).toContainText(`/${campaign.slug}/iniciativas/${campaign.id}`);
  await expect(popup.getByTestId('popup-link').getByRole('link', { name: /Abrir la ficha pública/ })).toHaveAttribute('target', '_blank');
  await expect(popup.getByTestId('popup-sponsors')).toBeVisible();
  await expect(popup.getByTestId('popup-analysis')).toContainText('Falta para llegar al 100 %');

  // Auto-Impulso (Sprint 5.21, decisiones 81 y 239): sin elegir si se ve (la ficha lo dice siempre al aplicarse), con su tope y lo que falta; se arma en dos
  // pasos y cancelar no arma nada. Lo que falta (150 €) pasa del tope de esta campaña, y lo avisa.
  const boost = popup.getByTestId('boost-panel');
  await expect(boost.getByRole('radio')).toHaveCount(0);
  await expect(boost.getByTestId('boost-gap')).toContainText('150,00');
  await expect(boost.getByTestId('boost-over-cap')).toBeVisible();
  await popup.getByTestId('boost-start').click();
  await expect(popup.getByRole('group', { name: 'Confirma que lo armas' })).toContainText('Nadie lo verá antes');
  await popup.getByRole('button', { name: 'Cancelar' }).click();
  await expect(popup.getByTestId('boost-start')).toBeVisible();
  const armed = await withE2eDb((db) => db.query<{ armed: boolean }>(`SELECT "selfBoostArmedAt" IS NOT NULL AS armed FROM "Initiative" WHERE "id" = $1`, [campaign.id]));
  expect(armed.rows[0]!.armed).toBe(false);

  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);
  if (isMobile) {
    const fits = await popup.evaluate((node) => node.getBoundingClientRect().width <= window.innerWidth && node.scrollWidth <= node.clientWidth + 1);
    expect(fits, 'el pop-up cabe en 430 px sin desbordar').toBe(true);
  }

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('initiative-popup')).not.toBeVisible();
  await expect(page.getByTestId('bi-global').locator('tbody tr', { hasText: campaign.title }).getByTestId('open-popup')).toBeFocused();

  // La ficha 360º de una entidad **con** campañas lleva la tabla de iniciativas y su selector «Mostrar»: a 430 px nada se sale de la pantalla (fallo del recorrido manual).
  const orgId = await withE2eDb(async (db) => (await db.query<{ id: string }>(`SELECT "id" FROM "Organization" WHERE "slug" = $1`, [campaign.slug])).rows[0]!.id);
  await page.goto(`/admin/entidades/${orgId}`);
  await server(page.getByTestId('bi-global').locator('tbody tr', { hasText: campaign.title })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});

test('la campaña con retorno negativo avisa con 🚨 y explica por qué no se toca lo ya publicado', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  const loss = await cloneLossMakingEvent(entity.slug);
  await page.goto('/admin');
  const negative = page.getByTestId('bi-global').locator('tbody tr', { hasText: loss.title });
  await server(negative.locator('[data-diagnosis="negative"]')).toBeVisible();
  await server(negative).toBeVisible();
  await negative.getByTestId('open-popup').click();
  const popup = page.getByTestId('initiative-popup');
  await server(popup.getByTestId('popup-negative')).toContainText('retorno negativo');
  await expect(popup.getByTestId('popup-negative')).toContainText('🚨');
  // No hay Auto-Impulso en una campaña con retorno negativo, y la explicación sale siempre (con o sin botón).
  await expect(popup.getByTestId('boost-panel')).toHaveCount(0);
  await expect(popup.getByTestId('fix-panel')).toContainText(/ya está publicada|No hay tarifas|Sube a los valores globales/);
  await expectNoSeriousA11yViolations(page);
  expect(errors).toEqual([]);
});

test('el Auto-Impulso se arma en silencio y, al cerrar la campaña en su fecha, completa la meta con una bonificación que la ficha dice sin importe', async ({ page, isMobile, request }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  // Faltan 50 €, dentro del tope de la campaña.
  const campaign = await cloneCampaign(entity.slug, 95_000);
  await page.goto('/admin');

  let popup = await openPopup(page, campaign.title);
  await expect(popup.getByTestId('boost-over-cap')).toHaveCount(0);
  await popup.getByTestId('boost-start').click();
  await popup.getByTestId('boost-confirm').click();
  // El pop-up se recarga con el Auto-Impulso armado y la opción de desarmarlo; no se ha movido dinero.
  await server(popup.getByTestId('boost-armed')).toBeVisible();
  await expect(popup.getByTestId('boost-disarm')).toBeVisible();
  await expectNoSeriousA11yViolations(page);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('initiative-popup')).not.toBeVisible();

  // Armado no se ve en ningún sitio: la ficha pública enseña solo lo recaudado de verdad y no dice nada del Auto-Impulso.
  const publicPath = `/${campaign.slug}/iniciativas/${campaign.id}`;
  await page.goto(publicPath);
  await server(page.getByTestId('wallet-escrow-id')).toBeVisible();
  await expect(page.getByTestId('self-boost-note')).toHaveCount(0);

  // Llega su fecha: la tarea del cierre la da por conseguida con la bonificación por lo que falta exacto. Lo recaudado sigue siendo solo dinero real.
  await withE2eDb((db) => db.query(`UPDATE "Initiative" SET "closesAt" = now() - interval '1 minute' WHERE "id" = $1`, [campaign.id]));
  const stateOf = async () =>
    (await withE2eDb((db) => db.query<{ status: string; raised: number; boost: number }>(`SELECT "status"::text AS status, "raisedCents" AS raised, "selfBoostCents" AS boost FROM "Initiative" WHERE "id" = $1`, [campaign.id]))).rows[0]!;
  await expireUntil(request, async () => (await stateOf()).status === 'GOAL_REACHED');
  expect(await stateOf()).toEqual({ status: 'GOAL_REACHED', raised: 95_000, boost: 5_000 });
  const boosts = await withE2eDb((db) =>
    db.query<{ contributions: number; journals: number }>(
      `SELECT (SELECT count(*)::int FROM "Contribution" WHERE "initiativeId" = $1 AND "type" = 'SELF_BOOST') AS contributions,
              (SELECT count(*)::int FROM "LedgerJournal" WHERE "initiativeId" = $1 AND "kind" = 'SELF_BOOST_INJECTION') AS journals`,
      [campaign.id]
    )
  );
  expect(boosts.rows[0]).toEqual({ contributions: 0, journals: 0 });

  // Ahora la ficha lo dice siempre, sin importe (decisión 236).
  await page.goto(publicPath);
  await server(page.getByTestId('self-boost-note')).toContainText('La plataforma KORUM también ayudó a conseguir el reto.');
  await expect(page.getByTestId('self-boost-note')).not.toContainText('€');
  // La barra sigue en el 95 % (solo dinero real), pero la meta ya no enseña ese porcentaje junto a «Completado al 100 %» (revisión de experiencia del 5.21).
  await expect(page.getByTestId('detail-goal')).toHaveText(/^Meta: 1\.000,00\s€$/);
  // Ni «Completado al 100 %» ni «¡100 % conseguido!» junto a una barra al 95 %: «Meta conseguida» (promotor, 2026-12-10).
  await expect(page.getByTestId('detail-status')).toHaveText(/Meta conseguida$/);
  await expect(page.getByTestId('detail-closed')).toHaveText('¡Meta conseguida! Aportaciones cerradas');
  await expect(page.getByTestId('detail-status')).not.toContainText('100');
  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);

  // Y el pop-up, la bonificación aplicada.
  await page.goto('/admin');
  popup = await openPopup(page, campaign.title);
  await server(popup.getByTestId('boost-applied')).toContainText('50,00');
  await expect(popup.getByTestId('boost-start')).toHaveCount(0);
  expect(errors).toEqual([]);
});

/** Documentos completos del titular de una entidad y su estado de KYB, directamente en la base de pruebas. */
async function prepareKyb(slug: string, status: 'SUBMITTED' | 'PENDING') {
  await withE2eDb(async (db) => {
    const { rows } = await db.query<{ id: string }>(`SELECT "id" FROM "Organization" WHERE "slug" = $1`, [slug]);
    const organizationId = rows[0]!.id;
    const present = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM "KybDocument" WHERE "organizationId" = $1 AND "replacedAt" IS NULL`, [organizationId]);
    if (present.rows[0]!.n === 0) {
      for (const kind of ['TAX_ID_CARD', 'STATUTES', 'REPRESENTATIVE_ID', 'ACCOUNT_OWNERSHIP']) {
        const file = await db.query<{ id: string }>(
          `INSERT INTO "FileAsset" ("id", "bucket", "objectKey", "visibility", "purpose", "mimeType", "sizeBytes", "sha256", "organizationId") VALUES ($1, 'private', $2, 'PRIVATE', 'KYB_DOCUMENT', 'application/pdf', 1000, $3, $4) RETURNING "id"`,
          [randomUUID(), `kyb/${randomUUID()}`, 'a'.repeat(64), organizationId]
        );
        await db.query(`INSERT INTO "KybDocument" ("organizationId", "kind", "fileId") VALUES ($1, $2::"KybDocumentKind", $3)`, [organizationId, kind, file.rows[0]!.id]);
      }
    }
    await db.query(`UPDATE "Organization" SET "kybStatus" = $2::"KybStatus", "kybSubmittedAt" = now(), "cif" = coalesce("cif", $3), "ley49" = false, "kybReviewNote" = NULL WHERE "id" = $1`, [
      organizationId,
      status,
      `G${Math.floor(10_000_000 + Math.random() * 89_999_999)}`
    ]);
  });
}

test('la ficha 360º enseña titular, firmas, tarifas, categorías, facturas y negocio; las tarifas rechazan lo imposible y se guardan', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  const invoiceNumber = await seedEntityInvoice(entity.slug);
  await page.goto('/admin');

  // Desde la tabla de entidades (columna «Gestión»).
  const row = page.getByTestId('bi-orgs').locator('tbody tr', { hasText: entity.name });
  await server(row).toBeVisible();
  await row.getByTestId('open-360').click();
  await server(page).toHaveURL(/\/admin\/entidades\/[^/]+$/);
  await server(page.getByTestId('org-title')).toContainText(entity.name);

  const holder = page.getByTestId('holder-facts');
  await expect(holder).toContainText('AFA CEIP Panel');
  await expect(holder).toContainText('Razón social del titular');
  await expect(holder).toContainText('Cuenta destino en Paycomet');
  // En esta prueba solo ha entrado quien dirige: la cofirma sigue con su invitación sin aceptar y aún no ocupa un puesto.
  await expect(page.getByTestId('seats-list').locator('[data-seat="DIRECTOR"]')).toHaveCount(1);
  await expect(page.getByTestId('seats-list')).toContainText('•••@');
  await expect(page.getByTestId('block-negocio').getByTestId('revenue-sources')).toBeVisible();
  // Una sola tabla de iniciativas (sin el top 10 de la portada).
  await expect(page.getByTestId('bi-top10')).toHaveCount(0);
  await expect(page.getByTestId('block-facturas')).toBeVisible();
  // Cada factura se descarga en PDF (Sprint 5.20b) y la descarga queda en la auditoría como un acceso de KORUM a los datos de la entidad.
  const invoiceRow = page.getByTestId('org-invoices').locator(`tr[data-invoice="${invoiceNumber}"]`);
  await expect(invoiceRow).toContainText('Liquidación de una campaña');
  const pdfLink = invoiceRow.getByRole('link', { name: `Descargar la factura ${invoiceNumber} en PDF` });
  await expect(pdfLink).toHaveText('PDF');
  const invoicePdf = await page.request.get((await pdfLink.getAttribute('href'))!, { headers: { 'sec-fetch-site': 'same-origin' } });
  expect(invoicePdf.status()).toBe(200);
  expect(invoicePdf.headers()['content-type']).toContain('application/pdf');
  expect((await invoicePdf.body()).subarray(0, 5).toString('latin1')).toBe('%PDF-');
  await withE2eDb(async (db) => {
    const { rows } = await db.query<{ action: string }>(
      `SELECT a.action FROM "AuditLog" a JOIN "Invoice" i ON a."targetId" = i.id::text AND a."targetType" = 'Invoice' WHERE i."invoiceNumber" = $1 ORDER BY a.id`,
      [invoiceNumber]
    );
    expect(rows.map((row) => row.action)).toContain('invoice.downloaded');
  });
  await expect(page.getByTestId('block-categorias').getByTestId('categories-list')).toBeVisible();

  // Tarifas: un decimal de más se rechaza en el campo; con valores válidos se guarda y la ficha lo recuerda.
  const tariffs = page.getByTestId('tariffs-form');
  await expect(page.getByTestId('tariffs-mode')).toContainText('valores globales');
  await tariffs.getByText('Aplicar una tarifa personalizada').click();
  const tramo1 = tariffs.getByLabel(/Tramo 1/);
  await tramo1.fill('4,567');
  await tariffs.getByTestId('tariffs-save').click();
  await expect(tramo1).toHaveAttribute('aria-invalid', 'true');
  await expect(tariffs.getByText('Escribe un número positivo').first()).toBeVisible();
  await tramo1.fill('4,5');
  await tariffs.getByLabel(/Tramo 2/).fill('3,5');
  await tariffs.getByTestId('tariffs-save').click();
  await server(page.getByText('Tarifa personalizada guardada.').first()).toBeVisible();
  await page.reload();
  await server(page.getByTestId('tariffs-mode')).toContainText('tarifas propias');
  await expect(page.getByTestId('tariffs-form').getByLabel(/Tramo 1/)).toHaveValue('4,50');
  // Y vuelve a los valores globales.
  await page.getByText('Aplicar una tarifa personalizada').click();
  await page.getByTestId('tariffs-save').click();
  await server(page.getByText('La entidad vuelve a los valores globales.').first()).toBeVisible();

  // Categorías: una propia nueva aparece en la lista.
  const name = `Huerto ${randomUUID().slice(0, 6)}`;
  await page.getByTestId('category-name').fill(name);
  await expectNoHorizontalOverflow(page);
  await page.getByTestId('category-name').press('Enter');
  await server(page.getByTestId('categories-list').locator(`[data-category="${name}"]`)).toBeVisible();

  // La tabla de iniciativas de la entidad ordena y abre el mismo pop-up que la portada.
  const initiatives = page.getByTestId('bi-global');
  if ((await initiatives.locator('tbody tr').count()) > 0) {
    await initiatives.getByRole('button', { name: /Ordenar por Meta/ }).click();
    await initiatives.getByTestId('open-popup').first().click();
    await server(page.getByTestId('initiative-popup').getByTestId('popup-summary')).toBeVisible();
    await page.keyboard.press('Escape');
  }

  await expectNoSeriousA11yViolations(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  expect(errors).toEqual([]);
});

test('la revisión del KYB devuelve con una nota sin datos personales o verifica, y avisa a quienes firman', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  await prepareKyb(entity.slug, 'SUBMITTED');

  // La entidad aparece en «esperando revisión» con su enlace.
  await page.goto('/admin/entidades');
  const waiting = page.getByTestId('kyb-waiting');
  await server(waiting).toContainText(entity.name);
  await waiting.locator('li', { hasText: entity.name }).getByTestId('review-kyb-link').click();
  await server(page).toHaveURL(/\/admin\/entidades\/[^/]+#kyb$/);

  const kyb = page.getByTestId('block-kyb');
  await expect(kyb.getByTestId('kyb-status')).toHaveAttribute('data-status', 'SUBMITTED');
  // Cada documento se abre en una pestaña nueva con la entidad en la dirección.
  const links = kyb.getByTestId('kyb-documents').getByRole('link');
  await expect(links).toHaveCount(4);
  await expect(links.first()).toHaveAttribute('href', new RegExp(`/api/panel/documentos/\\d+\\?orgSlug=${entity.slug}$`));

  // Devolver: la nota no puede llevar un email.
  await kyb.getByRole('radio', { name: /Devolver los documentos/ }).check();
  await kyb.getByTestId('kyb-note').fill('Escribid a afa@sol.example con el acta');
  await kyb.getByTestId('kyb-submit').click();
  await expect(kyb.getByText(/dato personal/)).toBeVisible();
  await kyb.getByTestId('kyb-note').fill('Falta la página con la firma del acta fundacional');
  await kyb.getByTestId('kyb-submit').click();
  await server(kyb.getByTestId('kyb-status')).toHaveAttribute('data-status', 'REJECTED');
  await expect(kyb).toContainText('Falta la página con la firma del acta fundacional');
  // Los avisos a quienes firman los cubre la prueba de integración: aquí la persona que dirige es además Super-Admin y no recibe avisos de su propia revisión.

  // La entidad corrige y vuelve a enviar: ahora se verifica.
  await prepareKyb(entity.slug, 'SUBMITTED');
  await page.reload();
  await server(page.getByTestId('block-kyb').getByTestId('kyb-status')).toHaveAttribute('data-status', 'SUBMITTED');
  await page.getByTestId('block-kyb').getByTestId('kyb-submit').click();
  await server(page.getByTestId('block-kyb').getByTestId('kyb-status')).toHaveAttribute('data-status', 'VERIFIED');
  await expect(page.getByTestId('kyb-review-form')).toHaveCount(0);
  const verified = await withE2eDb((db) => db.query<{ status: string; reviewed: boolean }>(`SELECT "kybStatus"::text AS status, ("kybReviewedById" IS NOT NULL) AS reviewed FROM "Organization" WHERE "slug" = $1`, [entity.slug]));
  expect(verified.rows[0]).toEqual({ status: 'VERIFIED', reviewed: true });

  await expectNoSeriousA11yViolations(page);
  expect(errors).toEqual([]);
});

test('las alertas de email fallido se vuelven a poner en cola', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  await enterAsSuperadmin(page, isMobile);
  const template = `qa.e2e${Math.floor(Math.random() * 1e6)}`;
  const messageKey = `e2e-${randomUUID()}`;
  await withE2eDb(async (db) => {
    await db.query(`INSERT INTO "OutboxMessage" ("idempotencyKey", "templateKey", "toAddress", "payloadJson", "status", "attempts", "lastError") VALUES ($1, $2, 'destino@familias.example', '{}'::jsonb, 'FAILED', 5, 'Rechazado')`, [messageKey, template]);
    await db.query(`INSERT INTO "OpsAlert" ("id", "type", "severity", "dedupeKey", "detailJson") VALUES ($1, 'EMAIL_DELIVERY_FAILED'::"OpsAlertType", 'WARNING'::"OpsAlertSeverity", $2, '{}'::jsonb)`, [randomUUID(), `email:failed:${template}`]);
  });

  await page.goto('/admin');
  const alerts = page.getByTestId('ops-alerts');
  const requeueButtons = alerts.locator('li[data-alert="EMAIL_DELIVERY_FAILED"]').getByTestId('requeue-emails');
  await server(requeueButtons.first()).toBeVisible();
  // La bandeja es de toda la plataforma y la misma prueba corre a la vez en escritorio y en móvil: otra alerta de emails fallidos puede estar delante. Se pulsa en las
  // que haya hasta que los mensajes de esta prueba vuelven a la cola (lo que importa es el estado en la base, no cuál de las alertas era).
  await expect(async () => {
    await page.goto('/admin');
    const buttons = alerts.locator('li[data-alert="EMAIL_DELIVERY_FAILED"]').getByTestId('requeue-emails');
    const count = await buttons.count();
    for (let index = 0; index < count; index += 1) {
      await alerts.locator('li[data-alert="EMAIL_DELIVERY_FAILED"]').getByTestId('requeue-emails').first().click();
      await page.waitForTimeout(400);
    }
    const status = (await withE2eDb((db) => db.query<{ status: string }>(`SELECT "status"::text AS status FROM "OutboxMessage" WHERE "idempotencyKey" = $1`, [messageKey]))).rows[0]!.status;
    expect(status).toBe('PENDING');
  }).toPass({ timeout: 90_000 });

  expect(errors).toEqual([]);
});

/** Persona con cuenta viva que ocupa un puesto de firma de la entidad (sin pasar por la invitación: lo que se prueba es la ficha, no el alta). */
async function seatPerson(slug: string, role: 'COSIGNER', createdAt: string): Promise<string> {
  const id = `e2e${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const email = `${id}@familias.example`;
  await withE2eDb(async (db) => {
    await db.query(`INSERT INTO "User" ("id", "name", "email", "canonicalEmail", "emailVerified", "updatedAt") VALUES ($1, 'Persona de pruebas', $2, $2, true, now())`, [id, email]);
    await db.query(
      `INSERT INTO "OrganizationMember" ("userId", "organizationId", "role", "roleLabel", "createdAt") VALUES ($1, (SELECT "id" FROM "Organization" WHERE "slug" = $2), $3::"MemberRole", 'Tesorería', $4::timestamp)`,
      [id, slug, role, createdAt]
    );
  });
  return id;
}

test('la ficha 360º solo consulta quién firma y cuántas firmas exige la entidad: sin botones de baja ni de confirmación (decisión del promotor, 2026-11-12)', async ({ page, isMobile }) => {
  const errors = trackConsoleErrors(page);
  const entity = await enterAsSuperadmin(page, isMobile);
  await seatPerson(entity.slug, 'COSIGNER', '2026-01-10T10:00:00Z');
  const id = await withE2eDb(async (db) => (await db.query<{ id: string }>(`SELECT "id" FROM "Organization" WHERE "slug" = $1`, [entity.slug])).rows[0]!.id);
  await page.goto(`/admin/entidades/${id}`);
  const seats = page.getByTestId('seats-list');
  await server(seats.locator('[data-seat="COSIGNER"]')).toBeVisible();
  await expect(seats.locator('[data-seat="DIRECTOR"]')).toBeVisible();
  await expect(page.getByTestId('signature-mode')).toHaveAttribute('data-mode', 'DOUBLE');
  await expect(page.getByTestId('signature-mode')).toContainText('Doble firma');
  // El Super-Admin no gestiona a quien firma: ni baja, ni confirmación, ni retención de pagos.
  await expect(page.getByTestId('seat-release-open')).toHaveCount(0);
  await expect(page.getByTestId('seat-review')).toHaveCount(0);
  await expect(page.getByText('KORUM no da de baja ni confirma puestos')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectNoSeriousA11yViolations(page);

  // La entidad elige firma única desde su panel: la consola lo refleja.
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "signatureMode" = 'SINGLE' WHERE "slug" = $1`, [entity.slug]));
  await page.reload();
  await server(page.getByTestId('signature-mode')).toHaveAttribute('data-mode', 'SINGLE');
  await expect(page.getByTestId('signature-mode')).toContainText('Firma única');
  await expectNoSeriousA11yViolations(page);
  expect(errors).toEqual([]);
});

for (const locale of ['ca', 'en'] as const) {
  test(`la ficha 360º, la lista de entidades y el pop-up se ven bien en ${locale}: sin claves sin traducir, accesibles y sin desbordar`, async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await enterAsSuperadmin(page, isMobile);
    await prepareKyb(entity.slug, 'SUBMITTED');
    const { id } = await withE2eDb(async (db) => ({ id: (await db.query<{ id: string }>(`SELECT "id" FROM "Organization" WHERE "slug" = $1`, [entity.slug])).rows[0]!.id }));

    await page.goto(`/${locale}/admin/entidades`);
    await server(page.getByTestId('kyb-waiting')).toContainText(entity.name);
    await expectNoMissingTranslations(page);
    await expectNoSeriousA11yViolations(page);
    await expectNoHorizontalOverflow(page);

    await page.goto(`/${locale}/admin/entidades/${id}`);
    await server(page.getByTestId('org-title')).toContainText(entity.name);
    await expectNoMissingTranslations(page);
    await expectNoSeriousA11yViolations(page);
    await expectNoHorizontalOverflow(page);

    await page.goto(`/${locale}/admin`);
    const campaign = await cloneCampaign(entity.slug);
    await page.reload();
    const popup = await openPopup(page, campaign.title);
    await expect(popup.getByTestId('boost-panel')).toBeVisible();
    await expectNoMissingTranslations(page);
    await expectNoSeriousA11yViolations(page);
    expect(errors).toEqual([]);
  });
}
