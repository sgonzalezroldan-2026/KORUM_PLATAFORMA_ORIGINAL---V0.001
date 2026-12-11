import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { vatOnTopOf } from '@/core/finance/vat';
import { mockNotificationSecrets } from '@/services/payments/provider-factory';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { emailTo, withE2eDb } from './auth-support';
import { E2E_SCHEMA } from './e2e-database';
import { E2E_SERVER_ENV } from './e2e-env';
import { expectMobileStackIsOneColumn, expectNoHorizontalOverflow, expectNoMissingTranslations, expectNoSeriousA11yViolations, trackConsoleErrors } from './helpers';
import { registerEntityAndEnterPanel } from './panel-support';

/**
 * Sprint 5.19b · Contracargo de algo ya liquidado (QA-PAY17), en el navegador. Una familia paga 25 € y 1,80 € de aportación voluntaria a una campaña que la entidad
 * ya ha liquidado; después reclama el pago con su tarjeta. Nada se descuenta a la entidad: quien firma recibe la petición de información con la referencia del
 * caso y la consola lo enseña en «Contracargos», con el expediente para la disputa. El Super-Admin lo cierra reclamando a la entidad lo que llegó a la campaña
 * (con motivo y explicación): quien firma recibe el resultado y el registro de actividad de la entidad lo anota. En escritorio, además, la tasa por contracargo del
 * motor de reglas. axe, 430 px, sin textos sin traducir ni errores de consola.
 */

const server = expect.configure({ timeout: 30_000 });
const EXPLANATION = 'El evento anunciado no se celebró y no se avisó a las familias; no consta ninguna lectura del QR.';
test.describe.configure({ timeout: 300_000 });

const provider = new MockPaycometProvider({ secrets: mockNotificationSecrets(String(E2E_SERVER_ENV.DATA_HMAC_SECRET)) });

/** Lo que Paycomet avisaría, firmado como lo firma el simulador del servidor de pruebas. */
async function notify(request: APIRequestContext, kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) {
  const { rawBody, contentType } = provider.buildNotification({ kind, order, amountCents });
  const response = await request.post('/api/webhooks/paycomet', { data: rawBody, headers: { 'content-type': contentType } });
  expect(response.status()).toBe(200);
}

async function runOutbox(request: APIRequestContext) {
  await withE2eDb((db) => db.query(`INSERT INTO "Job" ("idempotencyKey", "type", "payloadJson", "runAt", "updatedAt") VALUES ($1, 'OUTBOX_DISPATCH'::"JobType", '{}', now(), now())`, [`OUTBOX_DISPATCH:e2e-${randomUUID()}`]));
  const response = await request.get('/api/cron/outbox-dispatch', { headers: { authorization: `Bearer ${E2E_SERVER_ENV.CRON_SECRET}` } });
  expect(response.status()).toBe(200);
}

/** Una campaña de la entidad, ya liquidada, con un cobro de 26,80 € (25 € para la campaña y 1,80 € de aportación voluntaria). Devuelve su pedido. */
async function settledCampaignWithPayment(request: APIRequestContext, slug: string, title: string): Promise<{ initiativeId: number; order: string }> {
  const { initiativeId, organizationId } = await withE2eDb(async (db) => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Initiative' ORDER BY ordinal_position`, [E2E_SCHEMA]);
    const skip = new Set(['id', 'walletEscrowId', 'organizationId', 'sourceIdeaId', 'gatePinHash', 'gatePinExpiresAt', 'title', 'status', 'stepIndex', 'raisedCents', 'goalCents', 'closesAt', 'totalContributions', 'matchingPoolTotalCents', 'matchingPoolRemainingCents', 'matchingSponsorName', 'firstPayinAt', 'beforeFileId', 'afterFileId', 'coverFileId', 'closedAt']);
    const copy = columns.map((row) => row.column_name as string).filter((name) => !skip.has(name));
    const { rows } = await db.query(
      `INSERT INTO "Initiative" (${copy.map((name) => `"${name}"`).join(', ')}, "walletEscrowId", "organizationId", "title", "status", "stepIndex", "raisedCents", "goalCents", "closesAt")
       SELECT ${copy.map((name) => `i."${name}"`).join(', ')}, $1, (SELECT id FROM "Organization" WHERE slug = $2), $3, 'FUNDRAISING'::"InitiativeStatus", 4, 0, 100000, now() + interval '30 days'
       FROM "Initiative" i JOIN "Organization" o ON o.id = i."organizationId" WHERE o.slug = 'cervantes' AND i.format = 'BUDGET' ORDER BY i.id LIMIT 1 RETURNING id, "organizationId"`,
      [`WLT-ESC-${randomUUID().slice(0, 6).toUpperCase()}`, slug, title]
    );
    return { initiativeId: Number(rows[0].id), organizationId: String(rows[0].organizationId) };
  });
  const order = `KD${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "Contribution" ("organizationId", "initiativeId", "fiscalYear", "type", "amountCents", "guaranteeContributionCents", "totalChargedCents", "paymentMethod", "paycometOrder", "status", "guestEmail")
       VALUES ($1, $2, EXTRACT(YEAR FROM now())::int, 'DONATION', 2500, 180, 2680, 'BIZUM', $3, 'PENDING', $4)`,
      [organizationId, initiativeId, order, `familia-${randomUUID().slice(0, 8)}@familias.example`]
    )
  );
  await notify(request, 'PAYMENT', order, 2_680);
  // Liquidada: basta con una liquidación hecha para que el dinero ya no esté en la hucha.
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "EscrowPayout" ("organizationId", "initiativeId", "destinationType", "beneficiaryName", "netPaidCents", "korumFeeSettledCents", "status", "purposeConfirmedAt", "updatedAt")
       VALUES ($1, $2, 'ORGANIZATION', 'AMPA', 2500, 0, 'EXECUTED', now(), now())`,
      [organizationId, initiativeId]
    )
  );
  return { initiativeId, order };
}

async function checkPage(page: Page, isMobile: boolean) {
  if (isMobile) await expectMobileStackIsOneColumn(page);
  await expectNoHorizontalOverflow(page);
  await expectNoMissingTranslations(page);
  await expectNoSeriousA11yViolations(page);
}

/**
 * El caso de un pedido y su tasa de PAYCOMET, la del motor de reglas el día que llegó el contracargo (decisión 225). La prueba de la tasa la cambia mientras
 * corren las demás, así que cada una lee la de su caso en lugar de suponer 0 €.
 */
async function caseOf(order: string): Promise<{ caseId: number; feeCents: number }> {
  const row = await withE2eDb(async (db) => (await db.query(`SELECT c.id, c."feeCents" FROM "ChargebackCase" c JOIN "Contribution" k ON k.id = c."contributionId" WHERE k."paycometOrder" = $1`, [order])).rows[0]);
  return { caseId: Number(row.id), feeCents: Number(row.feeCents) };
}

/** Un importe de menos de 1.000 € como lo enseña la consola en castellano, como trozo de una expresión regular: «43,15 €». */
const euros = (cents: number): string => `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}\\s€`;
/** Lo que se reclama a la entidad: los 25 € que llegaron a la campaña más la tasa del caso con su IVA encima. */
const claimedOf = (feeCents: number) => 2_500 + feeCents + vatOnTopOf(feeCents);

test('contracargo de algo ya liquidado → en revisión sin descontar nada → petición de información → cierre reclamándolo a la entidad → resultado y registro', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  // La entidad, con quien firma (los avisos a quienes firman nunca van a un Super-Admin), y en otra ventana el Super-Admin, con su segundo factor recién pasado.
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await adminContext.newPage();
  const adminErrors = trackConsoleErrors(admin);
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  const title = `Excursión al museo ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { order } = await settledCampaignWithPayment(request, entity.slug, title);

  const since = Date.now();
  await notify(request, 'CHARGEBACK', order, 2_680);
  const { caseId, feeCents } = await caseOf(order);
  const reference = `CB-${caseId}`;

  // --- Quien firma recibe la petición de información, con la referencia y sin datos de quien pagó ---
  await runOutbox(request);
  const opened = await emailTo(entity.director, since, (text) => text.includes(reference) && text.includes('No se os descuenta nada'));
  expect(opened).toContain(`/panel/${entity.slug}/soporte#support-korum`);
  // Nunca quién pagó: ni su email ni su nombre (la familia pagó como invitada con un email «familia-…»).
  expect(opened).not.toMatch(/familia-[0-9a-f]{8}@/);

  // --- La consola: el enlace con lo que hay en revisión y la bandeja con el caso ---
  await admin.goto('/admin');
  await server(admin.getByTestId('nav-chargebacks')).toContainText(/Contracargos \(\d+ en revisión\)/);
  await admin.getByTestId('nav-chargebacks').click();
  await expect(admin).toHaveURL(/\/admin\/contracargos$/);
  const card = admin.getByTestId(`chargeback-case-${caseId}`);
  await server(card).toBeVisible();
  await expect(card).toContainText(`${reference} · ${title}`);
  await expect(card).toContainText(/26,80\s€/);
  await expect(card).toContainText(/25,00\s€/);
  await expect(card).toContainText(order);
  await expect(card.getByTestId(`chargeback-messages-${caseId}`)).toContainText(`aún no ha escrito citando ${reference}`);
  // El expediente para la disputa se descarga en PDF.
  const dossier = await admin.request.get((await card.getByTestId(`chargeback-dossier-${caseId}`).getAttribute('href'))!);
  expect(dossier.status()).toBe(200);
  expect(dossier.headers()['content-type']).toContain('application/pdf');
  await checkPage(admin, isMobile);

  // --- Cerrar reclamando a la entidad: el motivo y la explicación son obligatorios ---
  await card.getByTestId(`chargeback-outcome-${caseId}-CLAIMED_FROM_ENTITY`).check();
  await expect(card).toContainText(new RegExp(`Reclamar a la entidad ${euros(claimedOf(feeCents))}`));
  // El motivo viene puesto («disputa perdida», sin un fallo de KORUM, decisión 224); sin ninguno no se envía.
  await expect(card.getByTestId(`chargeback-reason-${caseId}`)).toHaveValue('DISPUTE_LOST');
  await card.getByTestId(`chargeback-reason-${caseId}`).selectOption('');
  await card.getByTestId(`chargeback-submit-${caseId}`).click();
  await expect(card.getByText('Elige el motivo de la reclamación.')).toBeVisible();
  await expect(card.getByText('Escribe al menos 20 caracteres.')).toBeVisible();
  await card.getByTestId(`chargeback-reason-${caseId}`).selectOption('EVENT_NOT_HELD');
  await card.getByTestId(`chargeback-explanation-${caseId}`).fill(EXPLANATION);
  await checkPage(admin, isMobile);
  const closedSince = Date.now();
  await card.getByTestId(`chargeback-submit-${caseId}`).click();
  const result = admin.getByTestId(`chargeback-result-${caseId}`);
  await server(result).toContainText('Se reclama a la entidad');
  await expect(result).toContainText(EXPLANATION);
  await expect(admin.getByTestId('chargebacks-resolved')).toContainText(reference);
  // Con la tasa de PAYCOMET, la tarjeta del cerrado dice también el total reclamado (N107).
  if (feeCents > 0) await expect(admin.getByTestId(`chargeback-claim-total-${caseId}`)).toContainText(new RegExp(euros(claimedOf(feeCents))));
  await checkPage(admin, isMobile);

  // --- En el libro mayor: lo que llegó a la campaña (con la tasa del caso y su IVA, si la tiene) es deuda de la entidad y el resto, pérdida de KORUM; nada sigue en revisión ---
  const ledger = await withE2eDb(async (db) =>
    (await db.query(`SELECT e.account, sum(CASE WHEN e.direction = 'DEBIT' THEN e."amountCents" ELSE -e."amountCents" END)::int AS net FROM "EscrowLedgerEntry" e JOIN "LedgerJournal" j ON j.id = e."journalId" JOIN "Contribution" k ON k.id = j."contributionId" WHERE k."paycometOrder" = $1 AND e.account IN ('CHARGEBACKS_IN_REVIEW', 'ORG_CLAIMS_RECEIVABLE', 'CHARGEBACK_LOSSES') GROUP BY e.account`, [order])).rows
  );
  expect(Object.fromEntries(ledger.map((row) => [row.account, row.net]))).toEqual({ CHARGEBACKS_IN_REVIEW: 0, ORG_CLAIMS_RECEIVABLE: claimedOf(feeCents), CHARGEBACK_LOSSES: 180 });

  // --- Quien firma recibe el resultado con su motivo; el registro de actividad de la entidad lo anota ---
  await runOutbox(request);
  const resolved = await emailTo(entity.director, closedSince, (text) => text.includes(reference) && text.includes('os reclamamos'));
  expect(resolved).toContain('El evento no se celebró o fue muy distinto de lo anunciado');
  expect(resolved).toContain(EXPLANATION);
  await page.goto(`/panel/${entity.slug}/auditoria`);
  await server(page.getByText('Se cerró la revisión de un contracargo').first()).toBeVisible();
  await checkPage(page, isMobile);

  // --- En catalán, la bandeja también ---
  await admin.goto('/ca/admin/contracargos');
  await server(admin.getByRole('heading', { level: 1, name: 'Retrocessions en revisió' })).toBeVisible();
  await expectNoMissingTranslations(admin);
  expect(errors).toEqual([]);
  expect(adminErrors).toEqual([]);
  await adminContext.close();
});

test('la tasa por contracargo del motor de reglas: lo imposible no se guarda; guardarla la deja en la auditoría', async ({ page, isMobile }) => {
  // Solo en escritorio: cambia un valor global que la otra ejecución leería a la vez.
  test.skip(isMobile, 'Cambia un valor compartido: una sola ejecución.');
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [entity.director]));
  try {
    await page.goto('/admin/reglas#contracargos');
    const block = page.getByTestId('chargeback-fee');
    await server(block).toBeVisible();
    await expect(block.getByTestId('chargeback-fee-status')).toContainText('Ahora no se asienta ninguna tasa por contracargo.');
    await block.getByTestId('chargeback-fee-input').fill('2000');
    await block.getByTestId('chargeback-fee-save').click();
    await expect(block.getByTestId('chargeback-fee-input')).toHaveAttribute('aria-invalid', 'true');
    await block.getByTestId('chargeback-fee-input').fill('15');
    await block.getByTestId('chargeback-fee-save').click();
    await server(block.getByTestId('chargeback-fee-status')).toContainText(/Ahora: 15,00\s€ por contracargo\./);
    await expect(block.getByTestId('chargeback-fee-status')).toBeFocused();
    const audit = await withE2eDb((db) => db.query(`SELECT 1 FROM "AuditLog" WHERE "action" = 'rules.chargeback_fee_updated' AND "occurredAt" > now() - interval '5 minutes'`));
    expect(audit.rowCount).toBeGreaterThanOrEqual(1);
    await expectNoSeriousA11yViolations(page);
    await expectNoHorizontalOverflow(page);
    await expectNoMissingTranslations(page);
    expect(errors).toEqual([]);
  } finally {
    await withE2eDb((db) => db.query(`UPDATE "GlobalConfig" SET "chargebackFeeCents" = 0 WHERE id = 'GLOBAL'`));
  }
});

/**
 * Sprint 5.20c3c · Volver a revisar un contracargo cerrado (QA-PAY28c, N35), en el navegador. El caso se reclamó a la entidad (25 €) y esta ya pagó 10 € desde su
 * panel. A petición suya, el Super-Admin lo revisa a su favor: se perdonan los 15 € que faltan y KORUM le debe los 10 € pagados, que aparecen en «Transferencias
 * pendientes» hasta marcarla hecha con su referencia (nunca un IBAN, un DNI o un teléfono) y la casilla. Quien firma recibe los dos emails. axe, 430 px, sin
 * textos sin traducir ni errores de consola.
 */
test('revisar a favor de la entidad un contracargo reclamado → se perdona lo que falta → transferencia pendiente → marcada hecha con su referencia', async ({ page, browser, request, isMobile }, testInfo) => {
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined, isMobile, hasTouch: isMobile });
  const admin = await adminContext.newPage();
  const adminErrors = trackConsoleErrors(admin);
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  const title = `Taller de teatro ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { order } = await settledCampaignWithPayment(request, entity.slug, title);
  await notify(request, 'CHARGEBACK', order, 2_680);
  const { caseId, feeCents } = await caseOf(order);
  const reference = `CB-${caseId}`;

  // --- Se cierra reclamándolo a la entidad ---
  await admin.goto('/admin/contracargos');
  const card = admin.getByTestId(`chargeback-case-${caseId}`);
  await server(card).toBeVisible();
  await card.getByTestId(`chargeback-outcome-${caseId}-CLAIMED_FROM_ENTITY`).check();
  await card.getByTestId(`chargeback-reason-${caseId}`).selectOption('EVENT_NOT_HELD');
  await card.getByTestId(`chargeback-explanation-${caseId}`).fill(EXPLANATION);
  await card.getByTestId(`chargeback-submit-${caseId}`).click();
  await server(admin.getByTestId(`chargeback-result-${caseId}`)).toContainText('Se reclama a la entidad');

  // --- La entidad paga 10 € de esa deuda desde su panel (cobro confirmado por el aviso firmado de PAYCOMET) ---
  const debtOrder = `KE${randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`;
  await withE2eDb((db) =>
    db.query(
      `INSERT INTO "EntityDebtPayment" ("organizationId", "debtId", "paycometOrder", "paymentMethod", "amountCents", "updatedAt")
       SELECT d."organizationId", d.id, $2, 'CARD', 1000, now() FROM "EntityDebt" d JOIN "Organization" o ON o.id = d."organizationId" WHERE o.slug = $1 AND d."origin" = 'CHARGEBACK_CLAIM'`,
      [entity.slug, debtOrder]
    )
  );
  await notify(request, 'PAYMENT', debtOrder, 1_000);

  // --- Sin petición de la entidad no se revisa; la pide desde su buzón prioritario citando el caso, con un justificante en PDF (decisión 226) ---
  await admin.reload();
  await server(admin.getByTestId(`chargeback-review-unrequested-${caseId}`)).toBeVisible();
  await page.goto(`/panel/${entity.slug}/soporte`);
  const korumForm = page.getByTestId('support-korum-form');
  await server(korumForm).toBeVisible();
  await korumForm.getByLabel('Sobre qué escribís').selectOption('PAYMENT');
  await korumForm.getByLabel('Asunto').fill(`Revisión del contracargo ${reference}`);
  await korumForm.getByLabel('Mensaje').fill('Pedimos la revisión: el evento se celebró en su fecha y adjuntamos el acta de asistencia firmada.');
  await korumForm.getByTestId('support-korum-file-input').setInputFiles({ name: 'acta-asistencia.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') });
  await server(korumForm.getByTestId('support-korum-file')).toContainText('acta-asistencia.pdf');
  await korumForm.getByRole('button', { name: 'Enviar mensaje a KORUM' }).click();
  await server(page.getByTestId('approvals-notice')).toContainText('Mensaje enviado a KORUM con el código TCK-');
  const requestTicketId = await withE2eDb(async (db) => Number((await db.query(`SELECT t.id FROM "SupportTicket" t JOIN "Organization" o ON o.id = t."organizationId" WHERE o.slug = $1 AND t."fromOrganization" AND t.subject = $2`, [entity.slug, `Revisión del contracargo ${reference}`])).rows[0].id));
  await withE2eDb(async (db) => expect(Number((await db.query(`SELECT count(*) FROM "SupportTicketAttachment" WHERE "ticketId" = $1`, [requestTicketId])).rows[0].count)).toBe(1));

  // --- La revisión: lo que movería cada respuesta, la explicación obligatoria y el resultado ---
  const since = Date.now();
  await admin.reload();
  await server(admin.getByTestId(`chargeback-review-open-${caseId}`)).toBeVisible();
  await admin.getByTestId(`chargeback-review-open-${caseId}`).click();
  const review = admin.getByTestId(`chargeback-review-${caseId}`);
  await expect(review).toContainText(new RegExp(`Se perdona lo que queda de la deuda \\(${euros(claimedOf(feeCents) - 1_000)}\\) y KORUM le transfiere a su cuenta verificada lo que ya pagó \\(10,00\\s€\\)`));
  await review.getByTestId(`chargeback-review-request-${caseId}-${requestTicketId}`).check();
  await review.getByTestId(`chargeback-review-outcome-${caseId}-IN_FAVOR`).check();
  await review.getByTestId(`chargeback-review-submit-${caseId}`).click();
  await expect(review.getByText('Escribe al menos 20 caracteres.')).toBeVisible();
  await expect(review.getByTestId(`chargeback-review-explanation-${caseId}`)).toBeFocused();
  await review.getByTestId(`chargeback-review-explanation-${caseId}`).fill('La entidad ha demostrado que el evento se celebró en la fecha anunciada, con las lecturas del QR en la puerta.');
  await checkPage(admin, isMobile);
  await review.getByTestId(`chargeback-review-submit-${caseId}`).click();
  // Revisado, el caso ya no se puede volver a revisar: el formulario desaparece.
  await server(admin.getByTestId(`chargeback-review-${caseId}`)).toHaveCount(0);

  // --- La transferencia pendiente: lo pagado, lo que falta y la cuenta verificada ---
  const reviewId = await withE2eDb(async (db) => Number((await db.query(`SELECT id FROM "ChargebackCaseReview" WHERE "caseId" = $1`, [caseId])).rows[0].id));
  const pending = admin.getByTestId(`review-return-card-${reviewId}`);
  await server(pending).toBeVisible();
  await expect(pending).toContainText(`${reference} · ${title}`);
  await expect(pending.getByTestId(`review-return-pending-${reviewId}`)).toContainText(/10,00\s€/);
  await expect(pending.getByTestId(`review-return-unverified-${reviewId}`)).toHaveCount(0);
  await checkPage(admin, isMobile);
  // Ni un IBAN en la referencia, ni sin la casilla.
  await pending.getByTestId(`review-return-reference-${reviewId}`).fill('ES91 2100 0418 4502 0005 1332');
  await pending.getByTestId(`review-return-submit-${reviewId}`).click();
  await expect(pending.getByTestId(`review-return-reference-${reviewId}`)).toHaveAttribute('aria-invalid', 'true');
  await expect(pending.getByTestId(`review-return-reference-${reviewId}`)).toBeFocused();
  await expect(pending.getByText('Marca la casilla cuando la transferencia esté hecha.')).toBeVisible();
  await pending.getByTestId(`review-return-reference-${reviewId}`).fill('TRF-2026-0042');
  await pending.getByTestId(`review-return-confirm-${reviewId}`).check();
  await pending.getByTestId(`review-return-submit-${reviewId}`).click();
  // Hecha, sale de «Transferencias pendientes» (otras pruebas que corren a la vez pueden dejar las suyas).
  await server(pending).toHaveCount(0);
  await checkPage(admin, isMobile);

  // --- En el libro mayor: lo pagado lo pierde KORUM y ya está transferido; la deuda, perdonada ---
  const ledger = await withE2eDb(async (db) =>
    (await db.query(`SELECT e.account, sum(CASE WHEN e.direction = 'DEBIT' THEN e."amountCents" ELSE -e."amountCents" END)::int AS net FROM "EscrowLedgerEntry" e JOIN "Organization" o ON o.id = e."organizationId" WHERE o.slug = $1 AND e.account IN ('ORG_CLAIMS_RECEIVABLE', 'ORG_REVIEW_RETURNS_PAYABLE') GROUP BY e.account`, [entity.slug])).rows
  );
  expect(Object.fromEntries(ledger.map((row) => [row.account, row.net]))).toEqual({ ORG_CLAIMS_RECEIVABLE: 0, ORG_REVIEW_RETURNS_PAYABLE: 0 });

  // --- Quien firma recibe el resultado y el aviso de la transferencia con su referencia ---
  await runOutbox(request);
  const reviewed = await emailTo(entity.director, since, (text) => text.includes(reference) && text.includes('Revisión terminada: a vuestro favor'));
  expect(reviewed).toMatch(new RegExp(`${euros(claimedOf(feeCents) - 1_000)}, se cancela`));
  const sent = await emailTo(entity.director, since, (text) => text.includes('TRF-2026-0042'));
  expect(sent).toMatch(/10,00\s€/);
  expect(errors).toEqual([]);
  expect(adminErrors).toEqual([]);
  await adminContext.close();
});

test('deshacer la revisión de un aviso de PAYCOMET dado por revisado por error: la nota obligatoria, se vuelve a asentar y abre su caso (decisión 228)', async ({ page, browser, request, isMobile }, testInfo) => {
  test.skip(isMobile, 'La consola se revisa en escritorio; la pantalla en móvil la cubre la portada de la consola.');
  const errors = trackConsoleErrors(page);
  const entity = await registerEntityAndEnterPanel(page, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "Organization" SET "kybStatus" = 'VERIFIED', "paycometSplitId" = $2 WHERE slug = $1`, [entity.slug, `split-e2e-${randomUUID().slice(0, 8)}`]));
  const adminContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  const admin = await adminContext.newPage();
  const adminErrors = trackConsoleErrors(admin);
  const korum = await registerEntityAndEnterPanel(admin, isMobile);
  await withE2eDb((db) => db.query(`UPDATE "User" SET "isSuperadmin" = true, "consoleConfidentialityVersion" = '2026-11-21', "consoleConfidentialityAcceptedAt" = now() WHERE lower("email") = lower($1)`, [korum.director]));
  const title = `Huerto escolar ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { order } = await settledCampaignWithPayment(request, entity.slug, title);

  // Un contracargo que PAYCOMET avisó y que alguien dio por revisado sin asentarlo (como la revisión a mano del Sprint 5.20c3c).
  const { rawBody, contentType } = provider.buildNotification({ kind: 'CHARGEBACK', order, amountCents: 2_680 });
  const check = provider.verifyNotification(rawBody, contentType);
  if (!check.valid) throw new Error('Aviso de prueba sin firma válida');
  const eventId = await withE2eDb(async (db) =>
    Number(
      (
        await db.query(
          `INSERT INTO "WebhookEvent" ("provider", "externalEventId", "paycometOrder", "signatureValid", "status", "attempts", "receivedAt", "payloadJson", "reviewedAt", "reviewedById", "reviewNote")
           SELECT 'paycomet', $1, $2, true, 'REVIEWED'::"WebhookStatus", 3, now() - interval '2 days', $3::jsonb, now(), u.id, 'Comprobado en PAYCOMET: el aviso está duplicado y no hay que asentarlo.' FROM "User" u WHERE lower(u."email") = lower($4) RETURNING id`,
          [check.notification.externalEventId, order, JSON.stringify(check.notification.payload), korum.director]
        )
      ).rows[0].id
    )
  );

  await admin.goto('/admin#avisos-revisados');
  const notice = admin.getByTestId(`reviewed-notice-${eventId}`);
  await server(notice).toBeVisible();
  await expect(notice).toContainText(`Contracargo del pedido ${order}`);
  await expect(notice).toContainText('Nota de la revisión: Comprobado en PAYCOMET');
  await notice.getByTestId(`reviewed-notice-undo-${eventId}`).locator('summary').click();
  // Sin una nota de al menos 10 caracteres no se puede deshacer.
  await expect(notice.getByTestId(`reviewed-notice-submit-${eventId}`)).toBeDisabled();
  await notice.getByTestId(`reviewed-notice-note-${eventId}`).fill('Revisado por error: el contracargo sí está en PAYCOMET.');
  await checkPage(admin, isMobile);
  await notice.getByTestId(`reviewed-notice-submit-${eventId}`).click();
  await server(admin.getByText('Revisión deshecha: el aviso se ha asentado.')).toBeVisible();
  await server(admin.getByTestId(`reviewed-notice-${eventId}`)).toHaveCount(0);

  // Asentado como si acabara de llegar: la campaña ya estaba liquidada, así que abre su caso en revisión, y queda en la auditoría.
  await withE2eDb(async (db) => {
    const event = (await db.query(`SELECT "status", "reviewedAt" IS NULL AS unreviewed, "reviewUndoneAt" IS NOT NULL AS undone FROM "WebhookEvent" WHERE id = $1`, [eventId])).rows[0];
    expect(event).toMatchObject({ status: 'PROCESSED', unreviewed: true, undone: true });
    const cases = (await db.query(`SELECT count(*)::int AS n FROM "ChargebackCase" c JOIN "Contribution" k ON k.id = c."contributionId" WHERE k."paycometOrder" = $1`, [order])).rows[0];
    expect(cases.n).toBe(1);
    const audit = (await db.query(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "action" = 'payment.notice_review_undone' AND "occurredAt" > now() - interval '10 minutes'`)).rows[0];
    expect(audit.n).toBeGreaterThan(0);
  });
  expect(errors).toEqual([]);
  expect(adminErrors).toEqual([]);
  await adminContext.close();
});
