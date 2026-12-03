import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { formatCents } from '@/core/finance/money';
import { createKeyring } from '@/core/security/crypto';
import { calculateSponsorCharge, newSponsorshipOrder, sponsorLevelOf, sponsorshipExpiry } from '@/core/sponsors/sponsorship-rules';
import { sealDonorTaxId, sealSponsorTaxId, sponsorTaxIdHmac } from '@/core/tax/tax-id-vault';
import { mockNotificationSecrets } from '@/services/payments/provider-factory';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.20b · Factura de la gestión de un comercio con contracargo (QA-FIS12, decisión 182), en el navegador. Un comercio dona 100 € a una campaña de una
 * entidad nueva que aún recauda y paga encima la gestión de KORUM con su IVA: KORUM le emite su factura (F1, serie FAC). Después el comercio reclama el pago con
 * su tarjeta. Como la campaña no se ha liquidado, el dinero sale de la hucha y no se abre ningún caso en «Contracargos»; la factura no se toca sola: la consola
 * levanta la alerta para que el Super-Admin decida. Elige «Anular la factura» porque la entidad emisora de la tarjeta indicó fraude: sale la rectificativa (R1,
 * serie REC, con los importes en negativo), la alerta se cierra y queda en la auditoría de la consola. axe, 430 px, sin textos sin traducir ni errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
test.describe.configure({ timeout: 300_000 });

const provider = new MockPaycometProvider({ secrets: mockNotificationSecrets(String(E2E_SERVER_ENV.DATA_HMAC_SECRET)) });
/** El mismo llavero que el servidor de pruebas (versión 1 de `ENCRYPTION_KEY`): el NIF del comercio se cifra como lo cifraría el pago. */
const keyring = createKeyring({ version: 1, key: String(E2E_SERVER_ENV.ENCRYPTION_KEY) });
const HMAC_SECRET = String(E2E_SERVER_ENV.DATA_HMAC_SECRET);
/** CIF válido de pruebas (el mismo que usa la prueba del pago de un comercio). */
const SPONSOR_TAX_ID = 'B12345674';

/** Lo que Paycomet avisaría, firmado como lo firma el simulador del servidor de pruebas. Si no responde 200, el mensaje dice por qué. */
async function notify(request: APIRequestContext, kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) {
  const { rawBody, contentType } = provider.buildNotification({ kind, order, amountCents });
  const response = await request.post('/api/webhooks/paycomet', { data: rawBody, headers: { 'content-type': contentType } });
  expect(response.status(), `aviso ${kind} de ${order}: ${await response.text()}`).toBe(200);
}

interface PaidSponsorship {
  organizationId: string;
  initiativeId: number;
  sponsorId: number;
  contributionId: number;
  order: string;
  feeCents: number;
  vatCents: number;
  totalChargedCents: number;
}

/**
 * Una campaña con presupuesto de la entidad, recaudando y sin liquidar (copiada de una de la semilla), y un comercio que le dona el nivel más bajo de la entidad.
 * El comercio y su cobro pendiente se guardan como los guarda `startSponsorship` en modo donación (mismos importes, NIF cifrado, datos de donante); el cobro lo
 * confirma después el aviso firmado de Paycomet, que es quien asienta el dinero y emite la factura de la gestión.
 */
async function paidSponsorship(request: APIRequestContext, slug: string, title: string): Promise<PaidSponsorship> {
  const { initiativeId, organization } = await withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 100000, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, title]
    );
    const { rows: orgs } = await db.query(`SELECT id, name, "sponsorDonationFeeBps", "sponsorTiersCents", "sponsorMode"::text AS mode FROM "Organization" WHERE slug = $1`, [slug]);
    return { initiativeId: Number(rows[0].id), organization: orgs[0] as { id: string; name: string; sponsorDonationFeeBps: number; sponsorTiersCents: number[]; mode: string } };
  });
  // Toda entidad nueva empieza con sus comercios en donación (Sprint 5.16a): sin IVA de la entidad, sin moderación y admitido al cobrarse.
  expect(organization.mode).toBe('DONATION');
  const tiers = organization.sponsorTiersCents.map(Number);
  const tierCents = Math.min(...tiers);
  const charge = calculateSponsorCharge(tierCents, Number(organization.sponsorDonationFeeBps), 'DONATION');
  const { level, rank } = sponsorLevelOf(tierCents, tiers);
  const order = newSponsorshipOrder();
  const email = `comercio-${randomUUID().slice(0, 8)}@comercio.example`;
  const businessName = `Ferretería del Barrio ${randomUUID().slice(0, 4)}`;
  const sealedCif = sealSponsorTaxId(keyring, organization.id, SPONSOR_TAX_ID);
  const donor = sealDonorTaxId(SPONSOR_TAX_ID, { keyring, hmacSecret: HMAC_SECRET });

  const { sponsorId, contributionId } = await withE2eDb(async (db) => {
    await db.query('BEGIN');
    try {
      const { rows: sponsors } = await db.query(
        `INSERT INTO "Sponsor" ("organizationId", "initiativeId", "name", "cifEnc", "cifKeyVersion", "cifHmac", "contactPerson", "phone", "email", "address", "website", "billingName", "billingAddress", "sector",
           "categoryLevel", "tierRank", "tierLabel", "amountCents", "feeGeneratedCents", "mode", "entityVatCents", "isMatchingPool", "promo", "code", "autoRenew", "status", "expiresAt")
         VALUES ($1, $2, $3, $4, $5, $6, 'Marta López', '600 11 22 33', $7, 'Calle Mayor 12, 08201 Sabadell', '', '', '', 'Ferretería',
           $8::"SponsorCategoryLevel", $9, $10, $11, $12, 'DONATION'::"SponsorMode", $13, false, '', '', false, 'PENDING'::"SponsorStatus", $14) RETURNING id`,
        [
          organization.id,
          initiativeId,
          businessName,
          sealedCif.cifEnc,
          sealedCif.cifKeyVersion,
          sponsorTaxIdHmac(HMAC_SECRET, organization.id, SPONSOR_TAX_ID),
          email,
          level,
          rank,
          `Donación íntegra ${formatCents(charge.amountCents, 'es')} (+${formatCents(charge.feeCents, 'es')} gestión)`,
          charge.amountCents,
          charge.feeCents,
          charge.entityVatCents,
          sponsorshipExpiry(new Date())
        ]
      );
      const sponsor = Number(sponsors[0].id);
      const { rows: contributions } = await db.query(
        `INSERT INTO "Contribution" ("organizationId", "initiativeId", "sponsorId", "guestEmail", "locale", "fiscalYear", "type", "amountCents", "totalChargedCents",
           "donorFullName", "donorProvinceCode", "donorTaxIdEnc", "donorTaxIdHmac", "donorTaxIdKeyVersion", "paymentMethod", "paycometOrder", "status")
         VALUES ($1, $2, $3, $4, 'es'::"Locale", EXTRACT(YEAR FROM now())::int, 'SPONSORSHIP'::"ContributionType", $5, $6, $7, '08', $8, $9, $10, 'CARD'::"PaymentMethod", $11, 'PENDING'::"ContributionStatus") RETURNING id`,
        [organization.id, initiativeId, sponsor, email, charge.amountCents, charge.totalChargedCents, businessName.toLocaleUpperCase('es'), donor.donorTaxIdEnc, donor.donorTaxIdHmac, donor.donorTaxIdKeyVersion, order]
      );
      await db.query('COMMIT');
      return { sponsorId: sponsor, contributionId: Number(contributions[0].id) };
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  });
  await notify(request, 'PAYMENT', order, charge.totalChargedCents);
  return { organizationId: organization.id, initiativeId, sponsorId, contributionId, order, feeCents: charge.feeCents, vatCents: charge.vatCents, totalChargedCents: charge.totalChargedCents };
}

/** Gestión, cuota de IVA y pérdida que el libro mayor reconoce hoy de un cobro (en positivo lo que es ingreso o deuda con Hacienda; la pérdida, en positivo si se asume). */
async function feeOnLedger(contributionId: number): Promise<{ fee: number; vat: number; loss: number }> {
  const rows = await withE2eDb(
    async (db) =>
      (
        await db.query(
          `SELECT e.account::text AS account, sum(CASE WHEN e.direction = 'CREDIT' THEN e."amountCents" ELSE -e."amountCents" END)::int AS net
             FROM "EscrowLedgerEntry" e JOIN "LedgerJournal" j ON j.id = e."journalId"
            WHERE j."contributionId" = $1 AND e.account IN ('KORUM_REVENUE_SPONSOR_FEE', 'TAX_PAYABLE_VAT', 'CHARGEBACK_LOSSES') GROUP BY e.account`,
          [contributionId]
        )
      ).rows as Array<{ account: string; net: number }>
  );
  const net = (account: string) => rows.find((row) => row.account === account)?.net ?? 0;
  return { fee: net('KORUM_REVENUE_SPONSOR_FEE'), vat: net('TAX_PAYABLE_VAT'), loss: 0 - net('CHARGEBACK_LOSSES') || 0 };
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

test('contracargo del pago de un comercio → alerta en la consola → la entidad emisora de la tarjeta indica fraude → rectificativa, alerta cerrada y auditoría', async ({ page, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  // Una entidad nueva (nunca las de la semilla, que leen otras pruebas). Quien la dirige hace aquí de Super-Admin, con su segundo factor recién pasado al darla de alta.
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED' WHERE slug = $1`, [entity.slug]));
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  const title = `Material de la biblioteca ${testInfo.project.name} ${Date.now().toString(36)}`;
  const paid = await paidSponsorship(request, entity.slug, title);

  // --- El cobro del comercio: suma a la campaña, queda admitido (donación) y KORUM le factura la gestión con el IVA encima ---
  const state = await withE2eDb(async (db) => ({
    contribution: (await db.query(`SELECT status::text AS status FROM "Contribution" WHERE id = $1`, [paid.contributionId])).rows[0],
    sponsor: (await db.query(`SELECT status::text AS status FROM "Sponsor" WHERE id = $1`, [paid.sponsorId])).rows[0],
    raised: (await db.query(`SELECT "raisedCents" FROM "Initiative" WHERE id = $1`, [paid.initiativeId])).rows[0]
  }));
  expect(state).toEqual({ contribution: { status: 'COMPLETED' }, sponsor: { status: 'APPROVED' }, raised: { raisedCents: paid.totalChargedCents - paid.feeCents - paid.vatCents } });
  const f1 = await withE2eDb(
    async (db) =>
      (await db.query(`SELECT id, "invoiceNumber", series, "invoiceType", "baseAmountCents", "taxAmountCents", "totalAmountCents" FROM "Invoice" WHERE "sponsorId" = $1 AND "invoiceType" = 'F1'`, [paid.sponsorId])).rows as Array<{
        id: number;
        invoiceNumber: string;
        series: string;
        invoiceType: string;
        baseAmountCents: number;
        taxAmountCents: number;
        totalAmountCents: number;
      }>
  );
  expect(f1).toHaveLength(1);
  const invoice = f1[0]!;
  expect(invoice).toMatchObject({ series: 'FAC', baseAmountCents: paid.feeCents, taxAmountCents: paid.vatCents, totalAmountCents: paid.feeCents + paid.vatCents });
  expect(invoice.invoiceNumber).toMatch(/^FAC-\d{4}-\d+$/);
  expect(await feeOnLedger(paid.contributionId)).toEqual({ fee: paid.feeCents, vat: paid.vatCents, loss: 0 });

  // --- El comercio reclama el pago con su tarjeta: la campaña no se ha liquidado, así que el dinero sale de la hucha (también la gestión y su IVA) ---
  await notify(request, 'CHARGEBACK', paid.order, paid.totalChargedCents);
  const dedupeKey = `INVOICE_RECTIFY_PENDING:${invoice.id}`;
  try {
    const raised = await withE2eDb(async (db) => ({
      contribution: (await db.query(`SELECT status::text AS status FROM "Contribution" WHERE id = $1`, [paid.contributionId])).rows[0],
      cases: (await db.query(`SELECT count(*)::int AS n FROM "ChargebackCase" WHERE "contributionId" = $1`, [paid.contributionId])).rows[0],
      alert: (await db.query(`SELECT status::text AS status, severity::text AS severity, "organizationId", "detailJson" FROM "OpsAlert" WHERE "dedupeKey" = $1`, [dedupeKey])).rows[0]
    }));
    // Nada en revisión en «Contracargos»: si hubiera caso abierto, la factura no se podría decidir todavía.
    expect(raised.contribution).toEqual({ status: 'CHARGEBACK' });
    expect(raised.cases).toEqual({ n: 0 });
    expect(raised.alert).toMatchObject({ status: 'OPEN', severity: 'WARNING', organizationId: paid.organizationId, detailJson: { cause: 'CHARGEBACK', contributionId: paid.contributionId, invoiceNumber: invoice.invoiceNumber } });
    expect(await feeOnLedger(paid.contributionId)).toEqual({ fee: 0, vat: 0, loss: 0 });

    // --- En la consola: la alerta de la entidad, sin el botón genérico de cerrar, con la decisión plegada ---
    await page.goto('/admin');
    const alert = page.getByTestId('ops-alerts').locator('li[data-alert="INVOICE_RECTIFY_PENDING"]', { hasText: entity.name });
    await server(alert).toBeVisible();
    await expect(alert).toContainText(`Factura de la gestión de un comercio devuelto o con contracargo, pendiente de rectificar o de decidir · ${entity.name}`);
    await expect(alert.getByTestId('resolve-alert')).toHaveCount(0);
    const decision = alert.getByTestId('sponsor-invoice-decision');
    const keep = decision.getByTestId('sponsor-invoice-KEEP');
    const voidIt = decision.getByTestId('sponsor-invoice-VOID');
    const submit = decision.getByTestId('sponsor-invoice-submit');
    await expect(keep).toBeHidden();
    await decision.getByText('Decidir la factura de la gestión del comercio').click();
    await expect(decision.locator('legend')).toHaveText(
      'Contracargo del pago de un comercio: su factura se mantiene salvo que la entidad emisora de la tarjeta indique fraude (la persona titular no autorizó el pago).'
    );
    // Las dos opciones, cada una con lo que pasa al elegirla; ninguna viene marcada y sin elegir no se puede guardar.
    await expect(decision.getByRole('radio', { name: /^Mantener la factura No hay fraude: la gestión sigue siendo ingreso con su IVA y lo que no se cobró lo asume KORUM\.$/ })).toBeVisible();
    await expect(decision.getByRole('radio', { name: /^Anular la factura \(la entidad emisora de la tarjeta indica fraude\) Sale una factura rectificativa y la gestión deja de ser ingreso, con su IVA\.$/ })).toBeVisible();
    await expect(keep).not.toBeChecked();
    await expect(voidIt).not.toBeChecked();
    await expect(submit).toHaveText('Guardar la decisión');
    await expect(submit).toBeDisabled();
    await voidIt.check();
    await expect(keep).not.toBeChecked();
    await expect(submit).toBeEnabled();
    await checkPage(page, isMobile);

    // --- Guardar: la rectificativa sale y la alerta desaparece de la bandeja ---
    await submit.click();
    // Si el servidor no pudiera guardarla, la propia decisión lo diría con un aviso: que la prueba falle diciendo cuál.
    const done = page.getByText('Factura anulada con su rectificativa');
    await server(done.or(decision.getByRole('alert'))).toBeVisible();
    await expect(decision.getByRole('alert'), 'la decisión no se guardó').toHaveCount(0);
    await expect(done).toBeVisible();
    await server(alert).toHaveCount(0);
    await expect(page.locator('#admin-alerts')).toBeFocused();

    const after = await withE2eDb(async (db) => ({
      rectifications: (
        await db.query(
          `SELECT "invoiceNumber", series, "invoiceType", "sponsorId", "organizationId", "baseAmountCents", "taxAmountCents", "totalAmountCents" FROM "Invoice" WHERE "rectifiesInvoiceId" = $1`,
          [invoice.id]
        )
      ).rows,
      alert: (await db.query(`SELECT status::text AS status, "resolvedAt" IS NOT NULL AS "resolved" FROM "OpsAlert" WHERE "dedupeKey" = $1`, [dedupeKey])).rows[0],
      audit: (await db.query(`SELECT action, "organizationId", "metadataJson" FROM "AuditLog" WHERE "targetType" = 'Invoice' AND "targetId" = $1 AND action LIKE 'invoice.chargeback_%'`, [String(invoice.id)])).rows
    }));
    expect(after.rectifications).toHaveLength(1);
    const r1 = after.rectifications[0];
    expect(r1).toMatchObject({
      series: 'REC',
      invoiceType: 'R1',
      sponsorId: paid.sponsorId,
      organizationId: paid.organizationId,
      baseAmountCents: -invoice.baseAmountCents,
      taxAmountCents: -invoice.taxAmountCents,
      totalAmountCents: -invoice.totalAmountCents
    });
    expect(String(r1.invoiceNumber)).toMatch(/^REC-\d{4}-\d+$/);
    expect(after.alert).toEqual({ status: 'RESOLVED', resolved: true });
    expect(after.audit).toEqual([{ action: 'invoice.chargeback_voided', organizationId: paid.organizationId, metadataJson: expect.objectContaining({ invoiceNumber: invoice.invoiceNumber, contributionId: paid.contributionId }) }]);
    // El libro ya no tenía la gestión (la deshizo el contracargo con la hucha): anularla no mueve nada más ni lo apunta como pérdida.
    expect(await feeOnLedger(paid.contributionId)).toEqual({ fee: 0, vat: 0, loss: 0 });
    await checkPage(page, isMobile);

    // --- La auditoría de la consola lo enseña (la entidad no: la factura es de KORUM al comercio) ---
    await page.goto(`/admin/auditoria?entidad=${paid.organizationId}&accion=invoice.chargeback_voided`);
    await server(page.getByTestId('audit-row')).toHaveCount(1);
    await expect(page.getByTestId('audit-row')).toContainText('Anulada la factura de un comercio: la entidad emisora de la tarjeta indicó fraude');
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
  } finally {
    // Si algo falla a medias, la alerta no se queda abierta ocupando la bandeja de otras pruebas.
    await withE2eDb((db) => db.query(`UPDATE "OpsAlert" SET status = 'RESOLVED', "resolvedAt" = now() WHERE "dedupeKey" = $1 AND status = 'OPEN'`, [dedupeKey]));
  }
});
