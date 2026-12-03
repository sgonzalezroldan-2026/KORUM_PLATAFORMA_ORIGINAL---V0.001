import { expect, test, type Page } from '@playwright/test';
import { withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.17b · campañas que superan la meta y pagos cerrados 20 minutos antes (QA-PAY18 y QA-PAY21; decisiones 68, 79, 129 y 130), como una familia real: la
 * tarjeta y la ficha dicen «¡Meta superada!» y siguen dejando aportar, la ficha enseña la quinta línea del desglose y a qué hora se cierran los pagos, el pago
 * avisa antes de pagar de que lo nuevo va a la reserva adicional del proyecto, y a menos de 20 minutos del cierre ya no se abre ningún pago. Castellano y
 * catalán, axe, 430 px y sin errores de consola. El cierre anticipado desde el panel, con dinero real del simulador, está en `panel-payout-refund.spec.ts`.
 */

const NAVIGATION = { timeout: 45_000 };
const server = expect.configure({ timeout: 30_000 });

test.describe.configure({ timeout: 240_000 });

/**
 * Una campaña de presupuesto en la entidad de la prueba (copia de una de la semilla): 100 € de meta (80 € de proveedor, 10 € de instalación, sin reserva, 5 € de
 * comisión y 5 € de pasarela). `over` pone lo recaudado de más ya guardado como lo dejan los cobros (parte por encima de la meta y su pasarela).
 */
async function campaign(slug: string, title: string, closesInMinutes: number, over: { cents: number; gatewayCents: number } | null, raisedCents = 10_000): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const set = ['walletEscrowId', 'organizationId', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'costMatCents', 'costInstCents', 'contingencyBps', 'bracketFeeCents', 'maintFeeCents', 'gatewayFeeCents', 'bracketRateAppliedBps', 'showPublicBreakdown', 'overGoalCents', 'overGoalGatewayCents', 'goalReachedAt'];
    const skip = new Set(['id', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'gateCode', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt', 'closedEarlyAt', 'closedEarlyById', 'expiredRefundAt', 'indexNowStatus', ...set]);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const walletId = `WLT-ESC-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const raised = raisedCents + (over?.cents ?? 0);
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, ${set.map((name) => `"${name}"`).join(', ')})
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, $4, 10000, now() + ($5 || ' minutes')::interval, 6,
              8000, 1000, 0, 500, 0, 500, 500, true, $6, $7, $8
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [walletId, slug, title, raised, String(closesInMinutes), over?.cents ?? 0, over?.gatewayCents ?? 0, over ? new Date() : null]
    );
    return Number(rows[0].id);
  });
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

test.describe('Sprint 5.17b · campaña que supera la meta y pagos cerrados 20 minutos antes', () => {
  test('la familia ve «¡Meta superada!», la quinta línea y la hora de cierre, puede seguir aportando con aviso, y a 19 minutos del cierre ya no', async ({ page, browser, isMobile }, testInfo) => {
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    const stamp = `${testInfo.project.name} ${Date.now().toString(36)}`;
    // 120 € de 100 €: 20 € de más, con 0,50 € de pasarela de esos pagos y el 5 % de comisión (1,00 €).
    const surpassedId = await campaign(entity.slug, `Toldos superados ${stamp}`, 10 * 24 * 60, { cents: 2_000, gatewayCents: 50 });
    // La misma con «KORUM cubre la pasarela» (Sprint 5.20a2, decisión 174): lo aportado de más solo paga la comisión (1,00 €).
    const coveredId = await campaign(entity.slug, `Toldos cubiertos ${stamp}`, 10 * 24 * 60, { cents: 2_000, gatewayCents: 50 });
    await withE2eDb((db) => db.query(`UPDATE "Initiative" SET "absorbsGatewayCostByKorum" = true, "gatewayCoveredAt" = now() WHERE id = $1`, [coveredId]));
    // Sin llegar a la meta (40 €): a 19 minutos del cierre ya no admite pagos.
    const closingId = await campaign(entity.slug, `Porterías a punto de cerrar ${stamp}`, 19, null, 4_000);

    const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const family = await context.newPage();
    const errors = trackConsoleErrors(family);

    // --- La tarjeta en la portada: sigue «Recaudando», con «¡Meta superada!», su cierre con la hora y el botón de aportar ---
    await family.goto(`/${entity.slug}`);
    const card = family.locator('article').filter({ hasText: `Toldos superados ${stamp}` });
    await server(card.getByTestId('card-goal-surpassed')).toHaveText(/¡Meta superada!/);
    await expect(card.getByTestId('card-closes-at')).toContainText(/Cierra el .+\d{1,2}:\d{2} \(hora de España\)/);
    await expect(card.getByRole('link', { name: /Aportar/ })).toBeVisible();
    // La de 19 minutos ya no admite pagos.
    const closingCard = family.locator('article').filter({ hasText: `Porterías a punto de cerrar ${stamp}` });
    await expect(closingCard.getByRole('link', { name: /Aportar/ })).toHaveCount(0);
    await expect(closingCard).toContainText('Pagos cerrados');
    await expect(closingCard).toContainText('Quedan menos de 24 horas');
    await expect(closingCard.getByTestId('card-closes-at')).toBeVisible();
    await checkPage(family, isMobile);

    // --- La ficha: el aviso, la hora a la que se cierran los pagos y la quinta línea del desglose ---
    await family.goto(`/${entity.slug}/iniciativas/${surpassedId}`);
    await server(family.getByTestId('detail-goal-surpassed')).toContainText('La meta ya está conseguida y la campaña sigue abierta: lo que se aporte ahora va a la reserva adicional del proyecto.');
    await expect(family.getByTestId('payments-close-note')).toContainText(/Los pagos se cierran 20 minutos antes de la hora de cierre, a las \d{1,2}:\d{2} \(hora de España\)\./);
    await expect(family.locator('#fview-detail')).toContainText(/Fecha límite: .+\d{1,2}:\d{2} \(hora de España\)/);
    await expect(family.locator('#fview-detail')).toContainText('Meta: 100,00 € (superada)');
    const breakdown = family.getByTestId('public-breakdown');
    await expect(breakdown).toContainText(/Total objetivo a recaudar\s*100,00\s€/);
    const surplus = family.getByTestId('public-breakdown-surplus');
    await expect(surplus).toContainText(/Reserva adicional del proyecto\s*20,00\s€/);
    await expect(surplus).toContainText(/Total recaudado\s*120,00\s€/);
    await expect(surplus).toContainText(/De ello, 1,50\s€ son la comisión de la plataforma y el coste de la pasarela de esos pagos/);
    await checkPage(family, isMobile);

    // --- El pago avisa antes de pagar de que lo nuevo va a la reserva adicional, y dice hasta cuándo está abierta ---
    await family.getByTestId('detail-cta').click();
    const modal = family.locator('#checkout-modal');
    await expect(modal).toBeVisible(NAVIGATION);
    await expect(modal.getByTestId('checkout-goal-surpassed')).toContainText('Lo que aportes ahora irá a la reserva adicional del proyecto, con la comisión de la plataforma y el coste de la pasarela de tu pago ya descontados.');
    // Sin la nota de «si no se llega a la meta…», que ya no es verdad: su aportación no depende de lograrla.
    await expect(modal).toContainText('Como la meta ya está conseguida, tu aportación no depende de lograrla');
    await expect(modal).not.toContainText('Si no se llega a la meta en el plazo');
    await expect(modal.getByTestId('checkout-closes-at')).toContainText(/Abierta hasta el .+\. Los pagos se cierran a las \d{1,2}:\d{2} \(hora de España\)\./);
    await expect(modal.getByRole('button', { name: /^Pagar .+ con Bizum$/ })).toBeVisible();
    await checkPage(family, isMobile);

    // --- KORUM cubre la pasarela: la quinta línea y el pago dicen que la pasarela de lo aportado de más la paga KORUM ---
    await family.goto(`/${entity.slug}/iniciativas/${coveredId}`);
    await server(family.getByTestId('public-breakdown-surplus')).toContainText(/De ello, 1,00\s€ son la comisión de la plataforma; la pasarela de esos pagos la paga KORUM/);
    await family.getByTestId('detail-cta').click();
    const coveredModal = family.locator('#checkout-modal');
    await expect(coveredModal).toBeVisible(NAVIGATION);
    await expect(coveredModal.getByTestId('checkout-goal-surpassed')).toContainText('con la comisión de la plataforma ya descontada; la pasarela de tu pago la paga KORUM.');
    await checkPage(family, isMobile);

    // --- KORUM deja de cubrirla mientras la familia elige: al pulsar no se cobra nada, se le dice y el aviso de arriba deja de prometerlo ---
    await withE2eDb((db) => db.query(`UPDATE "Initiative" SET "absorbsGatewayCostByKorum" = false, "gatewayCoveredAt" = NULL, "gatewayCoveredById" = NULL WHERE id = $1`, [coveredId]));
    const paymentsBefore = await withE2eDb(async (db) => Number((await db.query(`SELECT count(*) AS n FROM "Contribution" WHERE "initiativeId" = $1`, [coveredId])).rows[0].n));
    await coveredModal.getByLabel('📧 Tu email para enviarte al instante tu recibo o tus entradas QR').fill(`cubierta-${Date.now().toString(36)}@familia.example`);
    await coveredModal.getByTestId('payment-terms-check').check();
    await coveredModal.getByRole('button', { name: /^Pagar .+ con Bizum$/ }).click();
    await server(coveredModal).toContainText('La pasarela de pago de esta campaña ya no la paga KORUM: se ha actualizado mientras elegías. No se te ha cobrado nada. Ahora el coste de la pasarela de tu pago se descuenta de lo que va a la reserva adicional del proyecto');
    await expect(coveredModal.getByTestId('checkout-goal-surpassed')).toContainText('con la comisión de la plataforma y el coste de la pasarela de tu pago ya descontados.');
    await expect(coveredModal.getByTestId('checkout-goal-surpassed')).not.toContainText('la paga KORUM');
    // El botón estaba desactivado mientras se enviaba: el foco va al aviso, para no tener que recorrer el diálogo desde el principio.
    await expect(coveredModal.getByTestId('checkout-form-message')).toBeFocused();
    expect(await withE2eDb(async (db) => Number((await db.query(`SELECT count(*) AS n FROM "Contribution" WHERE "initiativeId" = $1`, [coveredId])).rows[0].n))).toBe(paymentsBefore);
    await checkPage(family, isMobile);

    // --- A 19 minutos del cierre: la ficha y el pago dicen que ya no se admiten pagos ---
    await family.goto(`/${entity.slug}/iniciativas/${closingId}`);
    await server(family.locator('#fview-detail')).toContainText('Esta iniciativa ya no admite aportaciones');
    await expect(family.getByTestId('detail-cta')).toHaveCount(0);
    await expect(family.getByTestId('payments-close-note')).toContainText(/Los pagos ya se cerraron, 20 minutos antes de la hora de cierre \(a las \d{1,2}:\d{2}, hora de España\)\./);
    await family.goto(`/${entity.slug}/iniciativas/${closingId}/aportar`);
    await expect(family.locator('#checkout-modal')).toContainText('Los pagos se cierran 20 minutos antes de su hora de cierre, y ese momento ya ha pasado.', NAVIGATION);

    // --- En catalán ---
    await family.goto(`/ca/${entity.slug}/iniciativas/${surpassedId}`);
    await server(family.getByTestId('detail-goal-surpassed')).toContainText('Meta superada!');
    await expect(family.getByTestId('public-breakdown-surplus')).toContainText('Reserva addicional del projecte');
    await expectNoMissingTranslations(family);

    // --- La ayuda del portal lo explica ---
    await family.goto(`/${entity.slug}/ayuda`);
    await family.getByText('¿Y si la iniciativa ya ha llegado a su meta?').click();
    await expect(family.getByText(/Sigue abierta hasta su fecha y puedes seguir aportando/)).toBeVisible();

    expect(errors).toEqual([]);
    await context.close();
  });
});
