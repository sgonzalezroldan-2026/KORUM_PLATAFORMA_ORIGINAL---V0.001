import { expect, test } from '@playwright/test';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.27a (QA-X02 y QA-X03) · «Vuestro camino en KORUM» en el cuadro de mandos y el interruptor de los retos de toda la entidad en sus ajustes (decisiones 266 y 268),
 * en escritorio (1440) y móvil (430), con axe y sin errores de consola. Una entidad recién dada de alta ve los siete pasos con el alta ya hecha (nunca en cero), los documentos como
 * siguiente paso y un enlace a donde se hace; en sus ajustes apaga y vuelve a encender los retos con un clic, y el estado queda dicho con palabras.
 */

test.describe.configure({ mode: 'serial', timeout: 300_000 });

const server = expect.configure({ timeout: 30_000 });

test.describe('camino de la entidad e interruptor de los retos', () => {
  test('el camino enseña los siete pasos y lleva a los documentos; los retos se apagan y se encienden desde los ajustes', async ({ page, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);

    // --- Camino: siete pasos, el alta hecha, los documentos como siguiente paso y su enlace ---
    await page.goto(`/panel/${entity.slug}`);
    const path = page.getByTestId('entity-path');
    await expect(path).toBeVisible();
    await expect(path.getByRole('heading', { level: 2, name: 'Vuestro camino en KORUM' })).toBeVisible();
    const steps = path.getByRole('list', { name: 'Los siete pasos de vuestro camino' }).getByRole('listitem');
    await expect(steps).toHaveCount(7);
    await expect(path.locator('[data-step="registered"]')).toHaveAttribute('data-state', 'done');
    await expect(path.locator('[data-step="registered"]')).toContainText('Hecho');
    await expect(path.locator('[data-step="documents"]')).toHaveAttribute('data-state', 'next');
    await expect(path.locator('[data-step="documents"]')).toContainText('Siguiente paso');
    await expect(path.locator('[data-step="payout"]')).toHaveAttribute('data-state', 'pending');
    await expect(path.getByTestId('path-cta-documents')).toHaveAttribute('href', new RegExp(`/panel/${entity.slug}/ajustes#documentos$`));
    // Sin barra ni cuenta atrás, y sin sello mientras falte algo.
    await expect(path.getByRole('progressbar')).toHaveCount(0);
    await expect(page.getByTestId('entity-path-stamp')).toHaveCount(0);
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);
    if (isMobile) await expectMobileStackIsOneColumn(page);

    // --- Interruptor de los retos en los ajustes: apaga, lo dice con palabras y vuelve a encender ---
    await page.goto(`/panel/${entity.slug}/ajustes#grupos`);
    const switchBox = page.getByTestId('challenges-switch');
    await expect(switchBox).toBeVisible();
    await expect(page.getByTestId('challenges-state')).toContainText('Retos por grupos encendidos');
    await switchBox.getByTestId('challenges-toggle').click();
    await server(page.getByTestId('challenges-state')).toContainText('Retos por grupos apagados');
    await expect(page.getByTestId('challenges-toggle')).toHaveText('Encender los retos');
    await page.reload();
    await expect(page.getByTestId('challenges-state')).toContainText('Retos por grupos apagados');
    await page.getByTestId('challenges-toggle').click();
    await server(page.getByTestId('challenges-state')).toContainText('Retos por grupos encendidos');
    await expectNoMissingTranslations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousA11yViolations(page);
    expect(errors).toEqual([]);
  });
});
