import { expect, test, type Page } from '@playwright/test';
import QRCode from 'qrcode';
import { withE2eDb } from './auth-support';
import { cutSelectTexts, expectBoardRowsReadable, expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 4.3 · Estudio dual, pizarra TCO y cartel A4 con QR (QA-S01), como una persona real: desde el estado vacío del cuadro de mandos abre el Estudio, empieza
 * con una plantilla, ve la pizarra cuadrada al céntimo (mantenimiento a «0,00 €»), recibe el aviso del candado semántico al escribir «ventiladores» en una
 * categoría al 0 %, guarda el borrador, ve que no puede publicar sin los documentos del titular y, verificados, publica con confirmación; la campaña recaudando
 * solo admite cambiar lo que no mueve dinero; el cartel A4 lleva un QR real a la ficha pública. Una taquilla se publica desde su plantilla con la meta del aforo completo. Catalán,
 * axe, 430 px y sin errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const NAVIGATION = { timeout: 45_000 };

test.describe.configure({ timeout: 300_000 });

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
  // Las filas de la pizarra se leen enteras: ni rótulos sin sitio ni importes partidos (Sprint 5.6).
  await expectBoardRowsReadable(page);
}

test.describe('Sprint 4.3 · Estudio dual y cartel A4 con QR', () => {
  test('plantilla → pizarra cuadrada → candado → borrador → publicar con confirmación → cartel con QR real; taquilla desde su plantilla', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    const studio = `/panel/${entity.slug}/estudio`;

    // --- «Vuestro camino en KORUM» (Sprint 5.27a): el paso «Primera iniciativa publicada» lleva al Estudio ---
    await server(page.getByTestId('path-cta-published')).toBeVisible();
    await page.getByTestId('path-cta-published').click();
    await expect(page).toHaveURL(new RegExp(`${studio}$`), NAVIGATION);
    await server(page.getByRole('heading', { level: 1, name: 'Estudio de edición' })).toBeVisible();
    await expect(page.getByTestId('studio-template-climate')).toBeVisible();
    await expect(page.getByTestId('studio-template-festival')).toBeVisible();
    await expect(page.getByTestId('studio-existing')).toHaveCount(0);
    await checkPage(page, isMobile);

    // --- Plantilla de mejora: el título y la descripción vienen rellenos, el presupuesto no ---
    await page.getByTestId('studio-template-climate').getByRole('link', { name: /Usar plantilla/ }).click();
    await server(page.getByRole('heading', { level: 1, name: 'Confort en las aulas' })).toBeVisible();
    await expect(page.getByLabel('Título de la iniciativa o del evento')).toHaveValue('Aulas más frescas y confortables');
    await expect(page.getByLabel('Presupuesto del proveedor (€)')).toHaveValue('0');
    // En escritorio ningún desplegable corta el texto de lo elegido (a 1440 la categoría se leía «Infraestructura…» y el premio del reto, a medias: repaso
    // del Sprint 5.6). En el móvil un premio largo no cabe en una línea y el desplegable del sistema lo enseña entero al abrirlo.
    if (!isMobile) expect(await cutSelectTexts(page)).toEqual([]);
    await expect(page.getByTestId('studio-publish')).toBeDisabled();
    await expect(page.getByTestId('studio-blockers')).toContainText('Falta el presupuesto');
    await expect(page.getByTestId('studio-blockers')).toContainText('Los documentos de la entidad aún no están verificados');

    // --- Pizarra en vivo: 3.800 € + 1.300 € + 10 % = 5.610 €; mantenimiento a 0,00 €; meta 5.890,00 € (pasarela de PAYCOMET con su IVA encima, decisión 173) ---
    await page.getByLabel('Presupuesto del proveedor (€)').fill('3800');
    await page.getByLabel('Instalación u obra (€)').fill('1300');
    await expect(page.getByTestId('studio-goal')).toHaveText(/^5\.890,00\s€$/);
    const lines = page.getByTestId('studio-tco-lines');
    await expect(lines).toContainText(/1\. Importe exento por defecto\s*1\.000,00\s€ al 0\s%/);
    await expect(lines).toContainText(/3\. Resto sujeto a tramo \(4\.610,00\s€ al 4\s%\)\s*184,40\s€/);
    await expect(lines).toContainText(/4\. Cargo de mantenimiento de la plataforma\s*0,00\s€/);
    await expect(lines).toContainText(/5\. Coste de la pasarela de pago \(Paycomet\), con su IVA\s*95,60\s€/);
    await expect(page.getByTestId('studio-gateway-formula')).toContainText(/Suma cuadrada: 5\.610,00\s€ \+ 184,40\s€ \+ 0,00\s€ \+ 95,60\s€ = 5\.890,00\s€/);
    await expect(page.locator('body')).not.toContainText(/desactivad/i);
    await checkPage(page, isMobile);

    // --- Candado semántico en vivo: «ventiladores» en una categoría al 0 % avisa; en una con tramos no ---
    const category = page.getByLabel('Categoría', { exact: true });
    // El texto de la plantilla habla de ventilación: en una categoría al 0 % el candado lo bloquea y paga por tramos.
    await category.selectOption('Comunidad y Viajes');
    await server(page.getByTestId('studio-lock-alert')).toContainText('ventilacion');
    await expect(page.getByTestId('studio-badge')).toContainText('Tramo');
    await page.getByLabel('Título de la iniciativa o del evento').fill('Excursión de fin de curso');
    await page.getByLabel('Descripción').fill('Autocar y entradas para todas las familias.');
    await expect(page.getByTestId('studio-lock-alert')).toHaveCount(0);
    await expect(page.getByTestId('studio-badge')).toContainText('Categoría al 0 % de comisión');
    await page.getByLabel('Título de la iniciativa o del evento').fill('Ventiladores para el comedor');
    await server(page.getByTestId('studio-lock-alert')).toContainText('ventiladores');
    await expect(page.getByTestId('studio-badge')).not.toContainText('Categoría al 0 %');
    await page.getByLabel('Título de la iniciativa o del evento').fill('Excursión de fin de curso');
    await expect(page.getByTestId('studio-lock-alert')).toHaveCount(0);
    await expect(page.getByTestId('studio-goal')).toHaveText(/^5\.\d{3},00\s€$/);
    await category.selectOption('Infraestructura y Confort');
    await page.getByLabel('Título de la iniciativa o del evento').fill('Aulas más frescas y confortables');
    await page.getByLabel('Descripción').fill('Ventilación y sombra para que se estudie mejor.');
    await expect(page.getByTestId('studio-goal')).toHaveText(/^5\.890,00\s€$/);

    // --- Fecha: más de 60 días se avisa junto al campo ---
    await page.getByLabel('Fecha límite').fill(new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10));
    await expect(page.getByRole('alert').filter({ hasText: 'más del máximo permitido' })).toBeVisible();
    await page.getByLabel('Fecha límite').fill(new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
    await expect(page.getByRole('alert').filter({ hasText: 'más del máximo permitido' })).toHaveCount(0);

    // --- Guardar borrador: la campaña existe y la dirección apunta a ella ---
    await page.getByTestId('studio-save').click();
    await server(page.getByText(/Borrador guardado\. Meta actual: 5\.890,00\s€/)).toBeVisible();
    await expect(page).toHaveURL(/\/estudio\?iniciativa=\d+$/);
    const initiativeId = Number(new URL(page.url()).searchParams.get('iniciativa'));
    expect(initiativeId).toBeGreaterThan(0);

    // --- Sin los documentos del titular verificados no se publica; con ellos, sí ---
    await expect(page.getByTestId('studio-publish')).toBeDisabled();
    await expect(page.getByTestId('studio-blockers').getByRole('link', { name: 'Ir a los documentos' })).toHaveAttribute('href', `/panel/${entity.slug}/ajustes#documentos`);
    await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED' WHERE slug = $1`, [entity.slug]));
    await page.reload();
    await expect(page.getByLabel('Presupuesto del proveedor (€)')).toHaveValue('3800');
    await expect(page.getByTestId('studio-blockers')).toHaveCount(0);
    await expect(page.getByTestId('studio-publish')).toBeEnabled();

    // --- Publicar pide confirmación; «No» devuelve a editar ---
    await page.getByTestId('studio-publish').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeFocused();
    await expect(dialog).toContainText(/meta de 5\.890,00\s€/);
    await dialog.getByRole('button', { name: 'No, seguir editando' }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByTestId('studio-publish').click();
    // Sprint 5.18 (decisión 87): las condiciones en euros, y sin la casilla marcada no se publica.
    const terms = page.getByTestId('studio-tariff-terms');
    await expect(terms).toContainText('Condiciones económicas de esta campaña');
    await expect(terms.getByTestId('studio-terms-total')).toContainText('Total para KORUM y la pasarela de pago');
    await expect(page.getByTestId('studio-confirm-publish')).toBeDisabled();
    await page.getByTestId('tariff-acceptance-check').check();
    await page.getByTestId('purpose-commitment-check').check();
    await page.getByTestId('studio-confirm-publish').click();
    const published = page.getByTestId('studio-published');
    await server(published).toBeVisible(NAVIGATION);
    await expect(published).toBeFocused();
    // Compartir al publicar (Sprint 5.5b): WhatsApp con el enlace de la ficha, en otra pestaña.
    const whatsapp = published.getByTestId('published-whatsapp-link');
    await expect(whatsapp).toHaveAttribute('href', new RegExp(`^https://wa\\.me/\\?text=.*%2F${entity.slug}%2Finiciativas%2F${initiativeId}`));
    await expect(whatsapp).toHaveAttribute('target', '_blank');
    await expect(page).toHaveURL(new RegExp(`/estudio\\?iniciativa=${initiativeId}&publicada=1$`));
    await expect(page.getByTestId('studio-publish')).toHaveCount(0);
    await expect(page.getByLabel('Presupuesto del proveedor (€)')).toBeDisabled();
    await expect(page.getByLabel('Título de la iniciativa o del evento')).toBeDisabled();
    await expect(page.getByLabel('Descripción')).toBeEnabled();
    await expect(page.getByTestId('studio-goal')).toHaveText(/^5\.890,00\s€$/);
    // Publicada, dice desde cuándo conserva las condiciones aceptadas (Sprint 5.18).
    await expect(page.getByTestId('studio-tariff-kept')).toContainText('conserva hasta el final las condiciones económicas que aceptasteis');
    await checkPage(page, isMobile);

    // Una campaña recaudando se edita solo en lo que no mueve dinero.
    await page.getByLabel('Descripción').fill('Ventilación y sombra para todas las aulas.');
    await page.getByTestId('studio-save').click();
    await server(page.getByText('Cambios guardados.')).toBeVisible();

    // --- El cuadro de mandos enseña «Editar en Estudio» y el cartel ---
    await page.goto(`/panel/${entity.slug}`);
    await expect(page.getByTestId(`edit-in-studio-${initiativeId}`)).toBeVisible();
    await expect(page.getByTestId('dashboard-new-initiative')).toBeVisible();
    await expect(page.getByTestId('dashboard-new-ticketing')).toBeVisible();
    await page.getByRole('link', { name: /Cartel A4 con QR: Aulas más frescas/ }).click();

    // --- Cartel A4: el QR es real y lleva a la ficha pública ---
    await server(page.getByRole('heading', { level: 1, name: /Cartel de «Aulas más frescas y confortables»/ })).toBeVisible(NAVIGATION);
    const publicPath = `/${entity.slug}/iniciativas/${initiativeId}`;
    // La dirección pública se fija al compilar (`NEXT_PUBLIC_APP_URL`), no con el servidor de la prueba: se compara con la de la compilación.
    const publicUrl = `${(process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '')}${publicPath}`;
    await expect(page.getByTestId('poster-url')).toHaveText(publicUrl.replace(/^https?:\/\//, ''));
    const expectedQr = await QRCode.toString(publicUrl, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
    // El navegador reescribe el SVG al insertarlo (orden y comillas de los atributos): se comparan los trazos del código, que son lo que se escanea.
    const drawn = await page.getByTestId('poster-qr').locator('path').evaluateAll((paths) => paths.map((path) => path.getAttribute('d')));
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn).toEqual([...expectedQr.matchAll(/ d="([^"]+)"/g)].map((match) => match[1]));
    await page.getByLabel('Título del cartel').fill('Mejoremos nuestras aulas');
    await expect(page.getByTestId('poster-title')).toHaveText('Mejoremos nuestras aulas');
    await expect(page.getByTestId('poster-sheet')).toContainText(/Hucha de la iniciativa WLT-ESC-/);
    await expect(page.getByTestId('poster-sheet')).not.toContainText(/escrow|banco/i);
    await expect(page.getByTestId('poster-download-qr')).toHaveAttribute('href', /^data:image\/png;base64,/);
    await checkPage(page, isMobile);
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByTestId('poster-sheet')).toBeVisible();
    await expect(page.getByTestId('poster-print')).toBeHidden();
    await page.emulateMedia({ media: 'screen' });

    // La dirección del QR abre la ficha de la campaña.
    await page.goto(publicPath);
    await server(page.getByRole('heading', { level: 1, name: 'Aulas más frescas y confortables' })).toBeVisible(NAVIGATION);

    // --- Taquilla: el festival se publica desde su plantilla, con la meta del aforo completo y sin pasos de más ---
    await page.goto(`${studio}?nueva=taquilla&plantilla=festival`);
    await server(page.getByRole('heading', { level: 1, name: 'Festival con entradas' })).toBeVisible();
    // La fila de los «Gastos de gestión digital» lleva una frase por valor: baja de línea entera y su rótulo no se queda sin sitio.
    await expect(page.locator('[data-board-row="phrase"]')).toHaveCount(1);
    await expectBoardRowsReadable(page);
    await expect(page.getByTestId('studio-goal')).toHaveText(/^1\.000,00\s€$/);
    await expect(page.getByTestId('studio-blockers')).toHaveCount(0);
    await expect(page.getByTestId('studio-publish')).toBeEnabled();
    await checkPage(page, isMobile);
    await page.getByTestId('studio-publish').click();
    // Sprint 5.18 (decisión 87): las condiciones económicas se aceptan con su casilla antes de publicar.
    await page.getByTestId('tariff-acceptance-check').check();
    await page.getByTestId('purpose-commitment-check').check();
    await page.getByTestId('studio-confirm-publish').click();
    await server(page.getByTestId('studio-published')).toBeVisible(NAVIGATION);
    const { rows } = await withE2eDb((db) =>
      db.query(`SELECT i."ticketSubtype", i."status", i."goalCents", i."ticketMax", i."ticketPriceCents" FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = $1 AND i.format = 'TICKETING'`, [entity.slug])
    );
    expect(rows[0]).toMatchObject({ ticketSubtype: 'EVENT', status: 'FUNDRAISING', goalCents: 100_000, ticketMax: 200, ticketPriceCents: 500 });

    // --- El selector del Estudio lista las dos campañas ---
    await page.goto(studio);
    await expect(page.getByTestId('studio-existing').getByRole('listitem')).toHaveCount(2);

    // --- Con una beca de medalla la pizarra no desborda a 430 px, y un borrador se descarta con confirmación ---
    await withE2eDb((db) => db.query(`UPDATE "Organization" SET "medalRank" = 2, "medalGrantAvailableCents" = 100000 WHERE slug = $1`, [entity.slug]));
    await page.goto(`${studio}?nueva=presupuesto&plantilla=playground`);
    await server(page.getByRole('heading', { level: 1, name: 'Patio y deporte' })).toBeVisible();
    await page.getByLabel('Presupuesto del proveedor (€)').fill('3800');
    await expect(page.getByTestId('studio-tco-lines')).toContainText(/2\. Beca exenta por medalla\s*1\.000,00\s€ al 0\s% \(medalla Plata · ahorro/);
    await checkPage(page, isMobile);
    // Al guardar sin título, el aviso sale junto al campo; con título, el borrador se guarda y el aviso está junto al botón.
    await page.getByLabel('Título de la iniciativa o del evento').fill('');
    await page.getByTestId('studio-save').click();
    await server(page.getByRole('alert').filter({ hasText: 'título de al menos 3 letras' }).first()).toBeVisible();
    await page.getByLabel('Título de la iniciativa o del evento').fill('Patio con juegos nuevos');
    await page.getByTestId('studio-save').click();
    await server(page.getByTestId('studio-saved')).toContainText('Borrador guardado');
    await expect(page.getByTestId('studio-discard')).toBeVisible();
    await page.getByTestId('studio-discard').click();
    const discardDialog = page.getByRole('alertdialog');
    await expect(discardDialog).toBeFocused();
    await discardDialog.getByRole('button', { name: 'No, conservarlo' }).click();
    await expect(page.getByTestId('studio-discard')).toBeFocused();
    await page.getByTestId('studio-discard').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('studio-discard')).toBeFocused();
    await page.getByTestId('studio-discard').click();
    await page.getByTestId('studio-confirm-discard').click();
    await expect(page).toHaveURL(new RegExp(`${studio}$`), NAVIGATION);
    await expect(page.getByTestId('studio-existing').getByRole('listitem')).toHaveCount(3);
    await expect(page.getByTestId('studio-existing')).toContainText('Cancelada');

    // --- La misma pantalla en catalán (el título de la campaña lo escribió la entidad: no se traduce) ---
    await page.goto(`/ca${studio}?iniciativa=${initiativeId}`);
    await server(page.getByRole('heading', { level: 1, name: 'Aulas más frescas y confortables' })).toBeVisible();
    await expect(page.getByTestId('studio-tco-lines')).toContainText(/Càrrec de manteniment de la plataforma\s*0,00\s€/);
    await checkPage(page, isMobile);

    expect(errors).toEqual([]);
  });

  // Al guardar por primera vez, Next vuelve a pedir la página al servidor y el Estudio se monta de nuevo. Con la red lenta, una confirmación abierta en ese
  // intervalo desaparecía sola (fallo intermitente de la E2E en móvil): ahora descartar y publicar esperan a que la campaña guardada esté abierta.
  test('guardar un borrador nuevo y pulsar «Descartar» enseguida, con la red lenta, no pierde la confirmación', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    await page.goto(`/panel/${entity.slug}/estudio?nueva=presupuesto&plantilla=playground`);
    await server(page.getByRole('heading', { level: 1, name: 'Patio y deporte' })).toBeVisible();
    await page.getByLabel('Presupuesto del proveedor (€)').fill('3800');
    // La respuesta del servidor con la campaña ya guardada tarda 3 segundos.
    await page.route(/estudio\?iniciativa=\d+/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await route.continue();
    });
    await page.getByTestId('studio-save').click();
    await server(page.getByTestId('studio-saved')).toContainText('Borrador guardado');
    // Mientras la campaña guardada se abre, descartar espera y lo dice con texto.
    await expect(page.getByTestId('studio-syncing')).toBeVisible();
    await expect(page.getByTestId('studio-discard')).toBeDisabled();
    // Al estar abierta, la confirmación aparece y ya no se va sola.
    await server(page.getByTestId('studio-discard')).toBeEnabled();
    await page.getByTestId('studio-discard').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeFocused();
    await page.waitForTimeout(1_500);
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'No, conservarlo' }).click();
    await expect(page.getByTestId('studio-discard')).toBeFocused();
    await expectNoSeriousA11yViolations(page);
    expect(errors).toEqual([]);
  });
});
