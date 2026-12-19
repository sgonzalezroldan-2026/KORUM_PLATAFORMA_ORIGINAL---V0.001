import { expect, test, type Locator } from '@playwright/test';
import { expectNoHorizontalOverflow, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';

/**
 * Sprint 5.25a · Familias: que más aporten y lo compartan (P12). En el navegador:
 * - la ficha en el móvil (título, avance y días, botón, reto, desglose), con «Aportar» fijo abajo al bajar (R-01);
 * - las cuatro preguntas nuevas de la ayuda y el formulario que llega desde «¿Algún problema con este pago?» (R-08);
 * - el portal, que solo enseña las pestañas con contenido (R-09).
 * El pago en una pantalla y el WhatsApp tras pagar se comprueban en `family-checkout-tickets.spec.ts`. Datos de la semilla: Cervantes (`cervantes`, con logros,
 * comercios y Ley 49 verificada) e IES Mediterráneo (`ies-mediterraneo`, sin Ley 49) y el club de básquet (`basket-valles`, sin logros ni comercios, con
 * campañas que se pueden patrocinar).
 */

const top = async (locator: Locator) => (await locator.boundingBox())?.y ?? Number.NaN;

test.describe('R-01 · la ficha en el móvil', () => {
  test('título, avance con el botón, reto y hucha, y la descripción al final; «Aportar» queda fijo abajo al bajar', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'Comprobación específica del viewport móvil.');
    const errors = trackConsoleErrors(page);
    await page.goto('/cervantes/iniciativas/1');
    const title = page.getByRole('heading', { level: 1 });
    const progress = page.getByTestId('detail-progress-panel');
    const cta = page.getByTestId('detail-cta');
    const vault = page.getByTestId('detail-vault');
    const about = page.getByRole('heading', { level: 2, name: 'Sobre esta iniciativa' });
    await expect(cta).toBeVisible();
    // QA-PRD01: el avance y el botón se ven sin desplazarse.
    await expect(progress.getByRole('progressbar')).toBeInViewport();
    await expect(cta).toBeInViewport({ ratio: 1 });
    const order = [await top(title), await top(progress), await top(cta), await top(vault), await top(about)];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Con el botón a la vista, no hay otro fijo abajo.
    const sticky = page.getByTestId('detail-cta-sticky');
    await expect(sticky).toBeHidden();
    await expectNoHorizontalOverflow(page);

    await about.scrollIntoViewIfNeeded();
    await page.mouse.wheel(0, 2_000);
    await expect(sticky).toBeVisible();
    await expect(sticky).toHaveAttribute('href', /\/cervantes\/iniciativas\/1\/aportar$/);
    await expectNoSeriousA11yViolations(page);
    // Al volver arriba, desaparece.
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(sticky).toBeHidden();
    expect(errors).toEqual([]);
  });

  test('en un móvil bajo, con el botón aún por debajo de la pantalla, el fijo ya se ve al cargar', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'Comprobación específica del móvil.');
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto('/cervantes/iniciativas/1');
    const cta = page.getByTestId('detail-cta');
    const sticky = page.getByTestId('detail-cta-sticky');
    await expect(cta).not.toBeInViewport();
    await expect(sticky).toBeVisible();
    await cta.scrollIntoViewIfNeeded();
    await expect(sticky).toBeHidden();
  });

  test('en escritorio no hay botón fijo', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'Comprobación específica del escritorio.');
    await page.goto('/cervantes/iniciativas/1');
    await page.mouse.wheel(0, 3_000);
    await expect(page.getByTestId('detail-cta-sticky')).toBeHidden();
  });
});

test.describe('R-08 · ayuda tras un pago', () => {
  test('las preguntas nuevas, y el enlace del recibo deja el tema del pago y su referencia para después de entrar', async ({ page }) => {
    const errors = trackConsoleErrors(page);
    await page.goto('/cervantes/ayuda?tema=pago&referencia=KD0123456789ABCDEF#support-title');
    for (const question of ['No me ha llegado el recibo ni la entrada', 'Puse mal mi email al pagar', '¿Cómo vuelvo a ver mi entrada o mis vales?', 'Me equivoqué al escribir mi NIF']) {
      await expect(page.getByText(question, { exact: true })).toBeVisible();
    }
    const login = page.getByRole('region', { name: 'Escríbenos' }).getByRole('link', { name: 'Iniciar sesión' });
    await expect(login).toHaveAttribute('href', /^\/login\?next=.*tema%3Dpago%26referencia%3DKD0123456789ABCDEF/);
    await expectNoSeriousA11yViolations(page);
    expect(errors).toEqual([]);
  });

  test('sin Ley 49 verificada no hay certificado fiscal, así que tampoco la pregunta de corregir el NIF', async ({ page }) => {
    await page.goto('/ies-mediterraneo/ayuda');
    await expect(page.getByText('No me ha llegado el recibo ni la entrada', { exact: true })).toBeVisible();
    await expect(page.getByText('Me equivoqué al escribir mi NIF', { exact: true })).toHaveCount(0);
  });
});

test.describe('R-09 · el portal solo enseña lo que tiene contenido', () => {
  test('sin logros, la pestaña «Logros» no sale; el buzón de ideas sí, y los comercios, si hay campañas que patrocinar', async ({ page }) => {
    await page.goto('/basket-valles');
    const nav = page.getByRole('navigation', { name: 'Secciones de la comunidad' });
    // Nombres cortos, iguales en la barra del móvil y en las pestañas del ordenador (Sprint 5.28).
    await expect(nav.getByText('Iniciativas', { exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Ideas', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Comercios', exact: true })).toBeVisible();
    await expect(nav.locator('[data-section="achievements"]')).toHaveCount(0);
    await expect(page.locator('#school-hero-header').getByRole('link', { name: /logro/i })).toHaveCount(0);
    // La página sigue existiendo: con su pestaña marcada como la actual.
    await page.goto('/basket-valles/logros');
    await expect(nav.locator('[data-section="achievements"] [aria-current]')).toHaveAttribute('aria-current', 'page');
  });

  test('con logros y comercios, las cinco pestañas', async ({ page }) => {
    await page.goto('/cervantes');
    await expect(page.getByRole('navigation', { name: 'Secciones de la comunidad' }).getByRole('listitem')).toHaveCount(5);
  });
});
