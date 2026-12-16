import { randomInt, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';
import { academicYearFor } from '@/core/finance/academic-year';
import { formatCents } from '@/core/finance/money';
import { vatOnTopOf } from '@/core/finance/vat';
import { quarterOf } from '@/core/ideas/idea-conversion';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { validateTaxId } from '@/core/tax/tax-id';
import { emailTo, holdingChargeClosings, withE2eDb } from './auth-support';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel, openFold } from './panel-support';

/**
 * Sprint 5.13 · Reglas de las entradas en navegador (QA-TKT10), con la compilación de producción (y, desde el Sprint 5.20b2, el aviso de lo que costaría a la
 * entidad cambiar la fecha o cancelar, QA-PAY19):
 *  - quien dirige cambia la fecha de un evento desde «Taquilla y portería»: ve hasta qué día puede elegir, confirma y el panel dice hasta cuándo pueden pedir
 *    la devolución; la persona que compró recibe el email con la fecha nueva y su enlace, lo abre sin cuenta, ve cuánto se le devolvería y la pide;
 *  - quien dirige cancela otro evento con ventas y el panel lo confirma; la persona que compró recibe el aviso de que se le devuelve el 100 %;
 *  - la pizarra del Estudio ya dice que el neto es «si se vende todo el aforo»;
 *  - (Sprint 5.20b2, decisiones 179 y 184) dos compras piden su dinero tras el cambio de fecha y llega la fecha con una sola entrada vendida: Liquidaciones dice
 *    que el cargo a la entidad se lo lleva todo, sin formulario, sin plazo de PAYCOMET ni entrega automática; la plataforma cierra la venta sola y quedan el
 *    cargo, la deuda y la factura en PDF.
 * Axe, 430 px, sin claves sin traducir y sin errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const EMAIL_LABEL = '📧 Tu email para enviarte al instante tu recibo o tus entradas QR';
const NAVIGATION = { timeout: 45_000 };
const octet = () => 1 + Math.floor(Math.random() * 250);
const DAY = 86_400_000;

test.describe.configure({ timeout: 300_000 });

/** Un evento con entradas de `priceCents` de la entidad de la prueba, sin ventas, que acaba dentro de `days` días. */
async function createEvent(slug: string, title: string, days: number, priceCents = 500): Promise<number> {
  return withE2eDb(async (db) => {
    const walletId = `WLT-ESC-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const closesAt = new Date(Date.now() + days * DAY);
    const { rows } = await db.query(
      `INSERT INTO "Initiative" ("walletEscrowId", "format", "organizationId", "academicYear", "title", "category", "stage", "status", "stepIndex", "closesAt", "quarter", "goalCents", "description",
         "ticketSubtype", "ticketPriceCents", "ticketMax", "ticketFeeMode", "ticketVenue", "quotaReservedAt", "updatedAt")
       VALUES ($1, 'TICKETING'::"InitiativeFormat", (SELECT id FROM "Organization" WHERE slug = $2), $3, $4, 'Taquilla', 'Infantil', 'FUNDRAISING'::"InitiativeStatus", 4,
         $5, $6, 50000, 'Prueba E2E de fecha y cancelación', 'EVENT'::"TicketSubtype", $7, 100, 'ADD'::"TicketFeeMode", 'Patio central', now(), now())
       RETURNING id`,
      [walletId, slug, academicYearFor(new Date()), title, closesAt, quarterOf(closesAt), priceCents]
    );
    return Number(rows[0].id);
  });
}

/**
 * Una familia compra una entrada como lo haría de verdad: ficha, pago con el simulador de PAYCOMET y webhook firmado. Así la compra tiene su asiento en el
 * libro mayor, que es lo que la devolución refleja (una compra escrita a mano en la base no se podría devolver). Devuelve lo que pagó, en céntimos.
 */
async function buyTicket(browser: Browser, slug: string, initiativeId: number, email: string): Promise<number> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { 'x-forwarded-for': `10.${octet()}.${octet()}.${octet()}` } });
  const page = await context.newPage();
  await page.goto(`/${slug}/iniciativas/${initiativeId}/aportar`);
  const modal = page.locator('#checkout-modal');
  await expect(modal).toBeVisible(NAVIGATION);
  await modal.getByLabel(EMAIL_LABEL).fill(email);
  await modal.getByTestId('payment-terms-check').check();
  await modal.getByRole('button', { name: /Tarjeta, Apple Pay o Google Pay/ }).click();
  await expect(page.getByText('Tarjeta, Apple Pay o Google Pay')).toBeVisible(NAVIGATION);
  await page.getByRole('button', { name: 'Confirmar el pago' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Tus entradas ya son tuyas/, NAVIGATION);
  await context.close();
  const { rows } = await withE2eDb((db) => db.query(`SELECT "totalChargedCents" FROM "Contribution" WHERE "initiativeId" = $1 AND "guestEmail" = $2 AND status = 'COMPLETED'`, [initiativeId, email]));
  return Number(rows[0].totalChargedCents);
}

const euros = (cents: number) => formatCents(cents, 'es');

/**
 * Lo que la entidad pagaría a KORUM si se devolviera entera esta compra (Sprint 5.20b2, decisiones 179 y 186): la gestión cobrada, con su IVA dentro, y el coste
 * de PAYCOMET del cobro y de devolverlo, con su IVA encima. Sale del libro mayor y del motor de reglas, como el aviso del panel.
 */
async function chargeOfFullRefund(initiativeId: number, email: string): Promise<number> {
  return withE2eDb(async (db) => {
    const { rows } = await db.query(
      `SELECT c."totalChargedCents" - i."ticketPriceCents" AS fee,
              (SELECT COALESCE(SUM(e."amountCents"), 0) FROM "LedgerJournal" j JOIN "EscrowLedgerEntry" e ON e."journalId" = j.id
                WHERE j."contributionId" = c.id AND j.kind = 'GATEWAY_FEE' AND e.account = 'GATEWAY_FEES_EXPENSE' AND e.direction = 'DEBIT') AS gateway,
              (SELECT "refundFeeCents" FROM "GlobalConfig" WHERE id = 'GLOBAL') AS "refundFee"
         FROM "Contribution" c JOIN "Initiative" i ON i.id = c."initiativeId"
        WHERE c."initiativeId" = $1 AND c."guestEmail" = $2 AND c.status = 'COMPLETED'`,
      [initiativeId, email]
    );
    const fee = Number(rows[0].fee);
    const gateway = Number(rows[0].gateway);
    const refundFee = Number(rows[0].refundFee);
    return fee + gateway + vatOnTopOf(gateway) + refundFee + vatOnTopOf(refundFee);
  });
}

/** La dirección del botón de un email (en texto plano, la línea que empieza por el dominio de la aplicación), como ruta relativa. */
function linkIn(text: string, pathPart: string): string {
  const line = text.split('\n').find((candidate) => candidate.includes(pathPart));
  if (!line) throw new Error(`el email no lleva un enlace a ${pathPart}`);
  const url = new URL(/https?:\/\/\S+/.exec(line)?.[0] ?? '');
  return `${url.pathname}${url.search}`;
}

/** Un CIF con dígito de control válido y distinto en cada ejecución: sin él, la factura de KORUM a la entidad queda pendiente (Sprint 5.20b). */
function validCif(): string {
  for (let number = 3_000_000 + randomInt(6_000_000); ; number += 1) {
    for (const control of '0123456789') {
      const cif = `G${number}${control}`;
      if (validateTaxId(cif).valid) return cif;
    }
  }
}

/**
 * Pasa una tarea como lo haría el cron (con su secreto), en una ejecución propia: la del hueco actual puede haberla gastado otra prueba. `SPLIT_WINDOW_GUARD`
 * espera a que ninguna otra prueba esté mirando una venta antes de que esa tarea la cierre (`holdingChargeClosings`).
 */
async function runCron(request: APIRequestContext, type: 'MASS_REFUND' | 'CAMPAIGN_EXPIRY' | 'SPLIT_WINDOW_GUARD', slug: string) {
  const run = async () => {
    await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, $2::"JobType", '{}', now(), now())`, [`${type}:e2e-${randomUUID()}`, type]));
    const response = await request.get(`/api/cron/${slug}`, { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
    expect(response.status()).toBe(200);
  };
  await (type === 'SPLIT_WINDOW_GUARD' ? holdingChargeClosings(run) : run());
}

/** Quien compró pide su dinero con el enlace del email del cambio de fecha, sin cuenta. */
async function claimRefund(browser: Browser, email: string, since: number) {
  const link = linkIn(await emailTo(email, since, (text) => text.includes('cambia de fecha')), '/entrada/devolucion');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(link);
  await server(page.getByTestId('event-refund-ask')).toBeVisible();
  await page.getByTestId('event-refund-ask').click();
  await page.getByTestId('event-refund-yes').click();
  await server(page.getByTestId('event-refund-done')).toContainText('Devolución pedida');
  await context.close();
}

test.describe('Sprint 5.13 · fecha y cancelación de un evento', () => {
  test('cambiar la fecha → email con enlace → devolución sin cuenta; cancelar otro evento → aviso del 100 %', async ({ page, browser, isMobile }) => {
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    const buyer = `compra-${randomUUID().slice(0, 8)}@pruebas.example`;
    const other = `compra-${randomUUID().slice(0, 8)}@pruebas.example`;
    const festivalId = await createEvent(entity.slug, 'Festival de primavera', 5);
    const tournamentId = await createEvent(entity.slug, 'Torneo de baloncesto', 6);
    const paid = await buyTicket(browser, entity.slug, festivalId, buyer);
    await buyTicket(browser, entity.slug, tournamentId, other);

    // --- Cambiar la fecha ---
    await page.goto(`/panel/${entity.slug}/taquilla`);
    const festival = page.getByTestId('gate-admin-event').filter({ has: page.getByRole('heading', { name: 'Festival de primavera' }) });
    await server(festival).toBeVisible();
    await expect(festival.getByRole('heading', { name: 'Fecha y cancelación' })).toBeVisible();
    await festival.getByTestId('event-reschedule').click();
    const dateField = festival.getByLabel('Nueva fecha del evento');
    await expect(dateField).toBeFocused();
    await expect(festival.getByTestId('event-reschedule-form')).toContainText('Quien compró la entrada vendida recibirá un email');
    // Antes de decidir, lo que costaría cada compra que pidiera su dinero y lo máximo (decisión 186): con una sola compra, lo mismo.
    const perPurchase = euros(await chargeOfFullRefund(festivalId, buyer));
    await expect(festival.getByTestId('event-reschedule-form')).toContainText(`Cada compra que pida su dinero os costará unos ${perPurchase} con su IVA`);
    await expect(festival.getByTestId('event-reschedule-form')).toContainText(`como hay una sola compra, como mucho ${perPurchase}`);
    await expectNoSeriousA11yViolations(page);
    if (isMobile) await expectNoHorizontalOverflow(page);
    const newDay = madridIsoDate(new Date(Date.now() + 12 * DAY));
    await dateField.fill(newDay);
    const since = Date.now();
    await festival.getByTestId('event-reschedule-confirm').click();
    await server(festival.getByTestId('event-schedule-done')).toContainText('Fecha cambiada al');
    await expect(festival.getByTestId('event-schedule-refund-open')).toContainText('pueden pedir su devolución hasta el');

    // --- La persona que compró: email con la fecha nueva y su enlace ---
    const mail = await emailTo(buyer, since, (text) => text.includes('cambia de fecha'));
    expect(mail).toContain('tus entradas valen para la nueva fecha');
    expect(mail).toContain('Este enlace es solo tuyo');
    const refundLink = linkIn(mail, '/entrada/devolucion');
    const family = await browser.newContext({ viewport: isMobile ? { width: 430, height: 932 } : { width: 1440, height: 900 }, isMobile, hasTouch: isMobile });
    const familyPage = await family.newPage();
    const familyErrors = trackConsoleErrors(familyPage);
    await familyPage.goto(refundLink);
    await server(familyPage.getByRole('heading', { level: 1, name: '«Festival de primavera» cambia de fecha' })).toBeVisible();
    await expect(familyPage.locator('main')).toContainText(euros(paid));
    await expect(familyPage.locator('main')).toContainText('Si no pides la devolución, tus entradas valen para la nueva fecha.');
    if (isMobile) await expectNoHorizontalOverflow(familyPage);
    await expectNoMissingTranslations(familyPage);
    await expectNoSeriousA11yViolations(familyPage);
    await familyPage.getByTestId('event-refund-ask').click();
    await expect(familyPage.getByTestId('event-refund-confirm')).toContainText(`Te devolveremos ${euros(paid)}`);
    await familyPage.getByTestId('event-refund-yes').click();
    await server(familyPage.getByTestId('event-refund-done')).toContainText('Devolución pedida');
    // Volver al enlace ya no ofrece otra devolución.
    await familyPage.reload();
    await server(familyPage.getByRole('heading', { level: 1, name: 'Ya has pedido la devolución' })).toBeVisible();
    // Un enlace retocado no sirve.
    await familyPage.goto(`${refundLink.slice(0, -1)}${refundLink.endsWith('a') ? 'b' : 'a'}`);
    await server(familyPage.getByRole('heading', { level: 1, name: 'Este enlace de devolución no es válido' })).toBeVisible();
    await expectNoSeriousA11yViolations(familyPage);
    expect(familyErrors).toEqual([]);
    await family.close();

    // --- Cancelar otro evento ---
    await page.goto(`/panel/${entity.slug}/taquilla`);
    const tournament = page.getByTestId('gate-admin-event').filter({ has: page.getByRole('heading', { name: 'Torneo de baloncesto' }) });
    await server(tournament).toBeVisible();
    await tournament.getByTestId('event-cancel').click();
    await expect(tournament.getByTestId('event-cancel-confirm')).toContainText('Se devolverá el 100 % de la entrada vendida');
    // Lo que costaría cancelar, antes de hacerlo (decisión 186).
    await expect(tournament.getByTestId('event-cancel-confirm')).toContainText(`Estas devoluciones las paga la entidad: KORUM os cobrará ${euros(await chargeOfFullRefund(tournamentId, other))} con su IVA`);
    // El foco va al aviso, no al botón que cancela: se lee entero y un Intro sin querer no cancela.
    await expect(tournament.getByTestId('event-cancel-confirm')).toBeFocused();
    await expectNoSeriousA11yViolations(page);
    const cancelledAt = Date.now();
    await tournament.getByTestId('event-cancel-yes').click();
    await server(page.getByText('Evento cancelado. Estamos devolviendo el 100 % a quienes compraron y les avisamos por email.')).toBeVisible();
    // Tras recargarse la tarjeta (ya cancelada), el aviso sigue ahí y conserva el foco.
    await server(tournament.getByTestId('gate-admin-closed')).toBeVisible();
    await expect(tournament.getByTestId('event-schedule-done')).toBeFocused();
    const notice = await emailTo(other, cancelledAt, (text) => text.includes('te devolvemos el 100 %'));
    expect(notice).toContain('Tus entradas ya no valen');

    // --- La pizarra del Estudio: el neto es «si se vende todo el aforo» ---
    await page.goto(`/panel/${entity.slug}/estudio`);
    await openFold(page, 'studio-new-menu');
    await page.getByTestId('studio-new-ticketing').click();
    await server(page.getByTestId('studio-ticket-net-note')).toContainText('al llegar la fecha del evento la entidad recibe lo vendido');
    await expect(page.locator('body')).toContainText('Neto para la entidad si se vende todo el aforo');
    await expectNoMissingTranslations(page);
    if (isMobile) await expectNoHorizontalOverflow(page);
    expect(errors).toEqual([]);
  });
});

test.describe('Sprint 5.20b2 · el cargo a la entidad se lleva toda la venta', () => {
  test('dos compras piden su dinero tras el cambio de fecha → llega la fecha → Liquidaciones: nada que entregar → la plataforma cierra la venta: cargo, deuda y factura', async ({ page, browser, request, isMobile }) => {
    test.setTimeout(420_000);
    const errors = trackConsoleErrors(page);
    const entity = await registerEntityAndEnterPanel(page, isMobile);
    // Titular con su CIF: la factura de KORUM por el cargo sale a su nombre (Sprint 5.20b).
    await withE2eDb((db) => db.query(`UPDATE "Organization" SET "cif" = $2 WHERE slug = $1`, [entity.slug, validCif()]));
    const eventId = await createEvent(entity.slug, 'Concierto de invierno', 5, 100);
    const [first, second, late] = ['primera', 'segunda', 'tardia'].map((who) => `${who}-${randomUUID().slice(0, 8)}@pruebas.example`) as [string, string, string];
    await buyTicket(browser, entity.slug, eventId, first);
    await buyTicket(browser, entity.slug, eventId, second);
    // Lo que pagará la entidad por devolver las dos compras (decisiones 179 y 185), leído del libro mayor mientras siguen cobradas.
    const charge = (await chargeOfFullRefund(eventId, first)) + (await chargeOfFullRefund(eventId, second));

    // --- Quien dirige cambia la fecha y las dos personas piden su dinero ---
    await page.goto(`/panel/${entity.slug}/taquilla`);
    const card = page.getByTestId('gate-admin-event').filter({ has: page.getByRole('heading', { name: 'Concierto de invierno' }) });
    await server(card).toBeVisible();
    await card.getByTestId('event-reschedule').click();
    await card.getByLabel('Nueva fecha del evento').fill(madridIsoDate(new Date(Date.now() + 12 * DAY)));
    const since = Date.now();
    await card.getByTestId('event-reschedule-confirm').click();
    await server(card.getByTestId('event-schedule-done')).toContainText('Fecha cambiada al');
    await claimRefund(browser, first, since);
    await claimRefund(browser, second, since);
    await runCron(request, 'MASS_REFUND', 'mass-refund');
    const refunded = () =>
      withE2eDb(async (db) => Number((await db.query(`SELECT count(*) AS n FROM "Contribution" WHERE "initiativeId" = $1 AND status = 'REFUNDED'`, [eventId])).rows[0].n));
    await expect.poll(refunded, { timeout: 60_000 }).toBe(2);

    // --- Una entrada más después del cambio (no puede pedir su dinero) y llega la fecha del evento ---
    await buyTicket(browser, entity.slug, eventId, late);
    // Desde que llega la fecha hasta mirar Liquidaciones, ninguna otra prueba pasa la tarea que cierra sola esta venta (`holdingChargeClosings`).
    const debt = await holdingChargeClosings(async () => {
      await withE2eDb((db) => db.query(`UPDATE "Initiative" SET "closesAt" = now() - interval '1 minute' WHERE id = $1`, [eventId]));
      await runCron(request, 'CAMPAIGN_EXPIRY', 'campaign-expiry');
      const sale = () =>
        withE2eDb(async (db) => (await db.query(`SELECT status, "raisedCents" AS raised, "maintFeeCents" AS maint FROM "Initiative" WHERE id = $1`, [eventId])).rows[0] as { status: string; raised: number; maint: number });
      await expect.poll(async () => (await sale()).status, { timeout: 60_000 }).toBe('GOAL_REACHED');
      // Queda 1,00 € de la entrada vendida, sin mantenimiento: el cargo es mayor, así que se lo lleva todo y el resto es deuda.
      expect(await sale()).toMatchObject({ raised: 100, maint: 0 });
      expect(charge).toBeGreaterThan(100);
      const owed = charge - 100;

      // --- Liquidaciones: el cargo se lo lleva todo; sin formulario, sin plazo de PAYCOMET y sin entrega automática ---
      await page.goto(`/panel/${entity.slug}/liquidaciones`);
      const ready = page.getByTestId(`payout-ready-${eventId}`);
      await server(ready).toBeVisible();
      await expect(page.getByTestId(`payout-blockers-${eventId}`)).toContainText('Las devoluciones que paga la entidad en esta venta se llevan todo lo que quedaba: no hay nada que entregar.');
      const chargeNote = page.getByTestId(`payout-entity-charge-${eventId}`);
      await expect(chargeNote).toContainText(`(2 compras) cuestan ${euros(charge)} con su IVA`);
      await expect(chargeNote).toContainText(`Lo que queda de la venta solo cubre ${euros(100)}: los otros ${euros(owed)} quedarán como deuda`);
      await expect(page.getByTestId(`payout-window-${eventId}`)).toHaveCount(0);
      await expect(page.getByTestId(`payout-auto-delivery-${eventId}`)).toHaveCount(0);
      await expect(page.getByTestId(`payout-form-${eventId}`)).toHaveCount(0);
      if (isMobile) await expectMobileStackIsOneColumn(page);
      await expectNoHorizontalOverflow(page);
      await expectNoMissingTranslations(page);
      await expectNoSeriousA11yViolations(page);
      if (!isMobile) {
        // Con el cargo, las cifras van en cinco columnas desde 1024 px: ningún importe se sale de la suya.
        await page.setViewportSize({ width: 1024, height: 900 });
        await expectNoHorizontalOverflow(page);
        const overflowing = await ready.locator('dl dd').evaluateAll((cells) => cells.filter((cell) => cell.scrollWidth > cell.clientWidth).length);
        expect(overflowing).toBe(0);
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      return owed;
    });

    // --- La tarea diaria cierra la venta sola: cargo descontado, deuda y factura ---
    await runCron(request, 'SPLIT_WINDOW_GUARD', 'split-window-guard');
    const closed = () =>
      withE2eDb(async (db) => (await db.query(`SELECT "closedByChargeAt" IS NOT NULL AS closed FROM "EscrowPayout" WHERE "initiativeId" = $1`, [eventId])).rows[0]?.closed === true);
    await expect.poll(closed, { timeout: 60_000 }).toBe(true);
    await page.reload();
    await server(page.getByTestId(`payout-closed-by-charge-${eventId}`)).toHaveText('Cerrada por el cargo');
    await expect(page.getByTestId(`payout-ready-${eventId}`)).toHaveCount(0);
    const charged = page.getByTestId(`entity-charge-${eventId}`);
    await expect(charged).toContainText('2 devoluciones');
    await expect(charged).toContainText(euros(charge));
    await expect(page.getByTestId(`entity-charge-debt-${eventId}`)).toContainText(`Quedó pendiente de pagar a KORUM: ${euros(debt)}`);
    // Lo que quedó como deuda nace como deuda con KORUM, con su plazo, en «Lo que debéis a KORUM» (Sprint 5.20c).
    await expect(page.getByTestId('organization-debts-total')).toContainText(`En total, pendiente de pagar a KORUM: ${euros(debt)}`);
    const invoice = page.getByTestId(`entity-charge-invoice-${eventId}`);
    await expect(invoice).toContainText(/Factura de KORUM FAC-\d{4}-\d{4,} \(PDF\)/);
    const pdf = await page.request.get((await invoice.getAttribute('href'))!, { headers: { 'sec-fetch-site': 'same-origin' } });
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['content-type']).toContain('application/pdf');
    expect((await pdf.body()).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    if (isMobile) await expectMobileStackIsOneColumn(page);
    await expectNoHorizontalOverflow(page);
    await expectNoMissingTranslations(page);
    await expectNoSeriousA11yViolations(page);
    expect(errors).toEqual([]);
  });
});
