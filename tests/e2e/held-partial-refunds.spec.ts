import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { academicYearFor } from '@/core/finance/academic-year';
import { quarterOf } from '@/core/ideas/idea-conversion';
import { inTransaction } from '@/lib/db';
import { createPrismaClient } from '@/lib/prisma';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { approvePartialRefundInTx } from '@/services/payments/partial-refunds';
import { mockNotificationSecrets } from '@/services/payments/provider-factory';
import { withE2eDb } from './auth-support';
import { E2E_SCHEMA, e2eBaseDatabaseUrl } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.19c · Devoluciones parciales retenidas por un contracargo (QA-PAY23, N27), en el navegador. Una familia compra 4 vales de 2 € (8,61 € con la gestión)
 * y gasta uno; la entidad cancela la venta y se aprueba devolverle lo no gastado (3 vales). Antes de que salga, la familia reclama el pago entero a su banco: el
 * aviso de PAYCOMET no se asienta y la devolución queda retenida, con su alerta. El Super-Admin la abre desde la alerta, ve que no se puede liberar (devolvería
 * dos veces) y la anula con su nota: el contracargo se asienta por el camino de siempre. axe, 430 px, sin textos sin traducir ni errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const DAY = 86_400_000;
const NOTE = 'Revisado con PAYCOMET: el banco retiró el cobro entero de la compra.';
test.describe.configure({ timeout: 300_000 });

const provider = new MockPaycometProvider({ secrets: mockNotificationSecrets(String(E2E_SERVER_ENV.DATA_HMAC_SECRET)) });

/** Lo que Paycomet avisaría, firmado como lo firma el simulador del servidor de pruebas. */
async function notify(request: APIRequestContext, kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number): Promise<number> {
  const { rawBody, contentType } = provider.buildNotification({ kind, order, amountCents });
  const response = await request.post('/api/webhooks/paycomet', { data: rawBody, headers: { 'content-type': contentType } });
  return response.status();
}

/** Venta de vales de la entidad con una compra de 4 vales pagada de verdad (el aviso del cobro asienta el pago y emite el pase) y un vale gastado. */
async function voucherPurchase(request: APIRequestContext, slug: string, title: string): Promise<{ initiativeId: number; contributionId: number; order: string }> {
  const order = `KV${randomUUID().replace(/-/g, '').slice(0, 14).toUpperCase()}`;
  const { initiativeId, contributionId } = await withE2eDb(async (db) => {
    const closesAt = new Date(Date.now() + 10 * DAY);
    const { rows } = await db.query(
      `INSERT INTO "Initiative" ("walletEscrowId", "format", "organizationId", "academicYear", "title", "category", "stage", "status", "stepIndex", "closesAt", "quarter", "goalCents", "description",
         "ticketSubtype", "ticketPriceCents", "ticketMax", "ticketsSold", "ticketFeeMode", "voucherValidUntil", "raisedCents", "quotaReservedAt", "updatedAt")
       VALUES ($1, 'TICKETING'::"InitiativeFormat", (SELECT id FROM "Organization" WHERE slug = $2), $3, $4, 'Taquilla', 'Todo el centro', 'FUNDRAISING'::"InitiativeStatus", 4, $5, $6, 20000,
         'Vales para el puesto de la fiesta.', 'VOUCHER'::"TicketSubtype", 200, 100, 0, 'ADD'::"TicketFeeMode", $7, 0, now(), now())
       RETURNING id`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, academicYearFor(new Date()), title, closesAt, quarterOf(closesAt), new Date(Date.now() + 60 * DAY)]
    );
    const id = Number(rows[0].id);
    const contribution = await db.query(
      `INSERT INTO "Contribution" ("organizationId", "initiativeId", "guestEmail", "canonicalEmail", "fiscalYear", "type", "ticketQuantity", "amountCents", "totalChargedCents", "paymentMethod", "status", "paycometOrder")
       VALUES ((SELECT id FROM "Organization" WHERE slug = $1), $2, $3, $3, EXTRACT(YEAR FROM now())::int, 'TICKET'::"ContributionType", 4, 800, 861, 'BIZUM'::"PaymentMethod", 'PENDING'::"ContributionStatus", $4) RETURNING id`,
      [slug, id, `familia-${randomUUID().slice(0, 8)}@pruebas.example`, order]
    );
    return { initiativeId: id, contributionId: Number(contribution.rows[0].id) };
  });
  expect(await notify(request, 'PAYMENT', order, 861)).toBe(200);
  // Un vale gastado en el puesto.
  await withE2eDb((db) => db.query(`UPDATE "TicketPass" SET "checkedInCount" = 1 WHERE "contributionId" = $1`, [contributionId]));
  return { initiativeId, contributionId, order };
}

/** La entidad canceló la venta y se aprueba devolver lo no gastado (el mismo código que la tarea de devoluciones, con sus asientos), aún sin enviar. */
async function approveUnspentRefund(contributionId: number): Promise<void> {
  const db = createPrismaClient({ connectionString: e2eBaseDatabaseUrl(), schema: E2E_SCHEMA });
  try {
    const approval = await inTransaction(db, (tx) => approvePartialRefundInTx(tx, contributionId, { reason: 'VOUCHER_SALE_CANCELLED', at: new Date() }));
    expect(approval).toEqual({ amountCents: 646, vouchers: 3 });
  } finally {
    await db.$disconnect();
  }
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

test('contracargo con lo no gastado pendiente de devolver → retenida con su alerta → no se libera → se anula y el contracargo se asienta', async ({ page, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const korum = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  const title = `Fichas de la feria ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { contributionId, order } = await voucherPurchase(request, korum.slug, title);
  await approveUnspentRefund(contributionId);

  // El banco retira el cobro entero antes de que salga la devolución: el aviso no se asienta y la devolución queda retenida.
  expect(await notify(request, 'CHARGEBACK', order, 861)).toBe(500);
  const held = await withE2eDb(async (db) => (await db.query(`SELECT status::text FROM "PartialRefund" WHERE "contributionId" = $1`, [contributionId])).rows[0].status);
  expect(held).toBe('ON_HOLD');

  // --- La consola: la alerta lleva a la devolución retenida ---
  await page.goto('/admin');
  const link = page.getByTestId('alert-held-refund-link').first();
  await server(link).toBeVisible();
  // Con su propio título, no el de un descuadre genérico de la conciliación.
  await expect(page.getByText('Devolución parcial retenida: revísala con PAYCOMET').first()).toBeVisible();
  await page.goto(`/admin/contracargos#devolucion-${contributionId}`);
  const card = page.getByTestId(`held-refund-${contributionId}`);
  await server(card).toBeVisible();
  await expect(card).toContainText(title);
  await expect(card).toContainText('3 vales sin gastar');
  await expect(card).toContainText(/6,46\s€/);
  await expect(card).toContainText(order);
  await expect(card.getByTestId(`held-refund-notices-${contributionId}`)).toContainText('Contracargo');
  // Liberarla no se ofrece: hay un aviso pendiente y devolvería dos veces.
  await expect(card.getByTestId(`held-refund-block-${contributionId}-RELEASED`)).toContainText('devolvería el dinero dos veces');
  await expect(card.getByTestId(`held-refund-outcome-${contributionId}-RELEASED`)).toHaveCount(0);
  await checkPage(page, isMobile);

  // --- Anularla: la nota es obligatoria ---
  await card.getByTestId(`held-refund-outcome-${contributionId}-CANCELLED`).check();
  await expect(card).toContainText('se asienta el aviso');
  await card.getByTestId(`held-refund-submit-${contributionId}`).click();
  await expect(card.getByText('Escribe al menos 20 caracteres.')).toBeVisible();
  await card.getByTestId(`held-refund-note-${contributionId}`).fill(NOTE);
  await checkPage(page, isMobile);
  await card.getByTestId(`held-refund-submit-${contributionId}`).click();
  await server(page.getByText('Devolución anulada.').first()).toBeVisible();
  await server(page.getByTestId(`held-refund-${contributionId}`)).toHaveCount(0);
  await expect(page.locator('#chargebacks-title')).toBeFocused();
  await checkPage(page, isMobile);

  // --- En la base: anulada, el contracargo asentado desde la hucha y nada pendiente de devolver ---
  const state = await withE2eDb(async (db) => ({
    refund: (await db.query(`SELECT status::text, "reviewOutcome" FROM "PartialRefund" WHERE "contributionId" = $1`, [contributionId])).rows[0],
    contribution: (await db.query(`SELECT status::text FROM "Contribution" WHERE id = $1`, [contributionId])).rows[0].status,
    ledger: Object.fromEntries(
      (
        await db.query(
          `SELECT e.account::text, sum(CASE WHEN e.direction = 'CREDIT' THEN e."amountCents" ELSE -e."amountCents" END)::int AS net FROM "EscrowLedgerEntry" e JOIN "LedgerJournal" j ON j.id = e."journalId" WHERE j."contributionId" = $1 AND e.account IN ('INITIATIVE_ESCROW', 'REFUNDS_PAYABLE') GROUP BY e.account`,
          [contributionId]
        )
      ).rows.map((row) => [row.account, row.net])
    )
  }));
  expect(state).toEqual({ refund: { status: 'CANCELLED', reviewOutcome: 'CANCELLED' }, contribution: 'CHARGEBACK', ledger: { INITIATIVE_ESCROW: 0, REFUNDS_PAYABLE: 0 } });

  // --- En catalán, la sección también ---
  await page.goto('/ca/admin/contracargos#retenidas');
  await server(page.getByTestId('block-retenidas')).toBeVisible();
  await expectNoMissingTranslations(page);
  expect(errors).toEqual([]);
});
