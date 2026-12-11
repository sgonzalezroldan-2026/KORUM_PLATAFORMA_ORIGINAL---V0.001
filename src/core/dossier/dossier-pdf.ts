import { entityChargeReference } from '@/core/finance/entity-debt-rules';
import type { MoneyLocale } from '@/core/finance/money';
import { renderLinesPdf, type PdfLine } from '@/core/pdf/text-pdf';
import type { DossierEntityCharge, DossierActor, DossierAuditRow, DossierData, DossierInitiativeView, DossierJournal, DossierPayoutView, DossierSignature } from './dossier-model';
import { contributionSection } from './dossier-pdf-contribution';
import { termsSection } from './dossier-pdf-terms';
import { DOSSIER_INDENT as INDENT, dossierPdfOptions, DossierSheet as Sheet, type DossierTexts } from './dossier-sheet';

export { dossierPdfOptions, pdfSafeText, type DossierTexts } from './dossier-sheet';

/**
 * Maquetación del expediente exportable (Sprint 5.8b) con el escritor de PDF del proyecto. Los textos llegan ya traducidos por las funciones de
 * `DossierTexts` (`audit.dossier.*` y los catálogos del visor de la auditoría); aquí no hay ninguno escrito ni se consulta nada: lo que no viene en
 * `DossierData` no puede salir en el PDF. Los importes pasan todos por `formatCents`.
 *
 * Orden de lectura: primero de qué entidad y de qué campaña se habla, después el objeto del expediente (la aportación o la liquidación, con sus firmas) y
 * al final lo que lo respalda (libro mayor, comprobaciones, emails y registro de actividad).
 */

function initiativeBrief(sheet: Sheet, data: DossierData) {
  const { t } = sheet.texts;
  const initiative = data.initiative;
  sheet.heading(t('sections.initiative'));
  sheet.row('labels.entity', `${data.entity.name} (${data.entity.legalName})`);
  sheet.row('labels.initiative', t('values.numbered', { id: initiative.id, name: initiative.title }));
  sheet.row('labels.wallet', initiative.walletEscrowId);
  sheet.row('labels.format', t(`formats.${initiative.format}`));
  sheet.row('labels.status', sheet.texts.status(initiative.status));
}

function initiativeFull(sheet: Sheet, data: DossierData, initiative: DossierInitiativeView) {
  const { t } = sheet.texts;
  initiativeBrief(sheet, data);
  sheet.row('labels.createdAt', sheet.moment(initiative.createdAt));
  sheet.row('labels.closesAt', sheet.moment(initiative.closesAt));
  // El primer cobro es una aportación: para la entidad, solo su día.
  sheet.row('labels.firstPayinAt', initiative.firstPayinAt === null ? t('values.notYet') : data.scope === 'entity' ? sheet.dayOf(initiative.firstPayinAt) : sheet.moment(initiative.firstPayinAt));
  // Una campaña cerrada sin fecha guardada no está «todavía sin cerrar»: no consta cuándo.
  sheet.row('labels.closedAt', initiative.closedAt ? sheet.moment(initiative.closedAt) : t(initiative.status === 'CLOSED' ? 'values.noDate' : 'values.notYet'));
  sheet.row('labels.goal', sheet.money(initiative.goalCents));
  sheet.row('labels.raised', sheet.money(initiative.raisedCents));
  sheet.row('labels.contributionCount', String(initiative.totalContributions));
  if (initiative.breakdown === 'mismatch') {
    sheet.heading(t('sections.breakdown'));
    sheet.text(t('breakdown.mismatch'));
  } else if (initiative.breakdown) {
    sheet.heading(t('sections.breakdown'));
    const { line1Cents, line2Cents, line3Cents, line4Cents } = initiative.breakdown;
    sheet.row('breakdown.line1', sheet.money(line1Cents));
    sheet.row('breakdown.line2', sheet.money(line2Cents));
    sheet.row('breakdown.line3', sheet.money(line3Cents));
    sheet.row('breakdown.line4', sheet.money(line4Cents));
    sheet.row('breakdown.total', sheet.money(line1Cents + line2Cents + line3Cents + line4Cents));
  }
  sheet.heading(t('sections.contributions'));
  const { matchingAddedCents, matchingDetail } = initiative;
  if (initiative.contributions.length === 0 && initiative.sponsorAllocations.count === 0 && matchingAddedCents === 0 && matchingDetail.length === 0) sheet.text(t('empty.contributions'));
  for (const group of initiative.contributions) {
    sheet.bullet(t('contributionGroup', { type: t(`contributionTypes.${group.type}`), status: t(`contributionStatuses.${group.status}`), count: group.count, total: sheet.money(group.totalCents) }));
  }
  // La bolsa Matching 2x: lo que ha añadido y sigue contando; en la consola, debajo, sus liberaciones por estado (detalle que no suma).
  if (matchingAddedCents > 0 || matchingDetail.length > 0) sheet.bullet(t('matchingAdded', { total: sheet.money(matchingAddedCents) }), matchingDetail.length > 0);
  matchingDetail.forEach((group, index) =>
    sheet.item(t('matchingDetail', { status: t(`contributionStatuses.${group.status}`), count: group.count, total: sheet.money(group.totalCents) }), INDENT, index < matchingDetail.length - 1)
  );
  if (initiative.sponsorAllocations.count > 0) sheet.bullet(t('sponsorAllocations', { count: initiative.sponsorAllocations.count, total: sheet.money(initiative.sponsorAllocations.totalCents) }));
  if (data.scope === 'entity') sheet.text(t('contributionsAnonymous'));
}

function payoutSection(sheet: Sheet, data: DossierData, payout: DossierPayoutView) {
  const { t } = sheet.texts;
  sheet.heading(t('sections.payout'));
  sheet.row('labels.payout', String(payout.id));
  // Una venta cerrada por el cargo, o una liquidación cerrada por la deuda (Sprint 5.20c), no envió nada: ni «enviada», ni destino, ni titular, ni fecha de envío.
  const closedByCharge = payout.closedByChargeAt !== null || payout.closedByDebtAt !== null;
  // Anulada antes de aprobarse porque la campaña se devolvió o se canceló (Sprint 5.20c3c, N83): no se aprobó ni movió dinero, así que no lleva sus cifras.
  const cancelled = payout.status === 'CANCELLED';
  // Lo descontado de la hucha (el cargo y la deuda) solo existe con la liquidación aprobada: una que espera firmas o una anulada aún no ha descontado nada.
  const approved = payout.escrowOutCents !== null;
  sheet.row(
    'labels.status',
    sheet.capital(payout.closedByChargeAt ? t('values.closedByChargeStatus') : payout.closedByDebtAt ? t('values.closedByDebtStatus') : t(`payoutStatuses.${payout.status}`))
  );
  if (!closedByCharge) {
    sheet.row('labels.destination', t(`destinations.${payout.destinationType}`));
    sheet.row('labels.beneficiary', payout.beneficiaryName);
  }
  if (payout.iban) sheet.row('labels.iban', payout.iban.bank ? t('values.ibanWithBank', { bank: payout.iban.bank, last4: payout.iban.last4 }) : t('values.iban', { last4: payout.iban.last4 }));
  if (!closedByCharge) sheet.row('labels.providerInvoice', sheet.yesNo(payout.hasProviderInvoice));
  if (payout.purposeConfirmedAt) sheet.row('labels.purposeConfirmed', sheet.moment(payout.purposeConfirmedAt));
  if (payout.autoDeliveredAt) sheet.row('labels.autoDelivered', sheet.moment(payout.autoDeliveredAt));
  if (payout.closedByChargeAt) sheet.row('labels.closedByCharge', sheet.moment(payout.closedByChargeAt));
  if (payout.closedByDebtAt) sheet.row('labels.closedByDebt', sheet.moment(payout.closedByDebtAt));
  // Ni la entrega automática ni la venta cerrada por el cargo o por la deuda las pidió nadie.
  if (!payout.autoDeliveredAt && !closedByCharge) sheet.row('labels.requestedAt', sheet.moment(payout.createdAt));
  if (cancelled) {
    if (payout.cancelledAt) sheet.row('labels.cancelledAt', sheet.moment(payout.cancelledAt));
    if (payout.cancelReason) sheet.row('labels.cancelReason', t(`cancelReasons.${payout.cancelReason}`));
  } else {
    sheet.row('labels.approvedAt', sheet.momentOrNotYet(payout.approvedAt));
    if (!closedByCharge) sheet.row('labels.executedAt', sheet.momentOrNotYet(payout.executedAt));
    sheet.row('labels.netPaid', sheet.money(payout.netPaidCents));
    // Con el Auto-Impulso, la comisión entera y la bonificación en negativo, como en la factura (Sprint 5.21, decisión 237).
    sheet.row('labels.korumFee', sheet.money(payout.korumFeeSettledCents + payout.selfBoostCents));
    if (payout.selfBoostCents > 0) sheet.row('labels.selfBoost', sheet.money(-payout.selfBoostCents));
  }
  // El cargo por las devoluciones que provocó la entidad (Sprint 5.20b2) sale de la hucha al aprobar, en su propia fila: no es pasarela.
  if (approved && payout.entityChargeDeductedCents > 0) sheet.row('labels.entityChargeDeducted', sheet.money(payout.entityChargeDeductedCents));
  // Lo que la liquidación descontó de lo que la entidad debía a KORUM (Sprint 5.20c): también sale de la hucha y no es pasarela. Se guarda desde que se pide,
  // pero hasta aprobarla no se ha descontado nada.
  if (approved && payout.debtCollectedCents > 0) sheet.row('labels.debtCollected', sheet.money(payout.debtCollectedCents));
  if (payout.autoDeliveredAt) sheet.text(t('autoDeliveryNote'));
  if (payout.closedByChargeAt) sheet.text(t('closedByChargeNote'));
  if (payout.closedByDebtAt) sheet.text(t('closedByDebtNote'));
  if (cancelled) sheet.text(t('cancelledNote'));
  // Lo que sale de la hucha al aprobar es la suma de las cifras: sin la pasarela, la entidad no podría cuadrar su liquidación.
  if (payout.escrowOutCents !== null) {
    const gatewayCents = payout.escrowOutCents - payout.netPaidCents - payout.korumFeeSettledCents - payout.entityChargeDeductedCents - payout.debtCollectedCents;
    if (gatewayCents >= 0) sheet.row('labels.gatewayInGoal', sheet.money(gatewayCents));
    sheet.row('labels.escrowOut', sheet.money(payout.escrowOutCents));
    // Si de la hucha salió menos que el proyecto, la comisión, el cargo y la deuda descontados juntos, algo no cuadra: se dice, no se calla.
    if (gatewayCents < 0) sheet.text(t('payoutGapMismatch'));
  }

  sheet.heading(t('sections.splits'));
  sheet.intro(t('splitsIntro'));
  // Una venta cerrada por el cargo, una liquidación cerrada por la deuda o una anulada antes de aprobarse no envían nada: no es un envío que falte.
  if (payout.totalSplits === 0) {
    const empty = payout.closedByChargeAt
      ? 'empty.splitsClosedByCharge'
      : payout.closedByDebtAt
        ? 'empty.splitsClosedByDebt'
        : cancelled
          ? 'empty.splitsCancelled'
          : ['PENDING_DOUBLE_CHECK', 'APPROVED'].includes(payout.status)
            ? 'empty.splits'
            : 'empty.splitsMissing';
    sheet.text(t(empty));
  }
  for (const group of payout.splitSummary) sheet.bullet(t('splitSummaryLine', { status: t(`splitStatuses.${group.status}`), count: group.count, total: sheet.money(group.totalCents) }));
  // Cobro a cobro, solo en la consola: la fecha y el importe de cada cobro dirían a la entidad de quién es cada aportación.
  if (data.scope !== 'console') return;
  for (const split of payout.splits) {
    sheet.bullet(t('splitLine', { id: split.contributionId, charged: sheet.moment(split.chargedAt), amount: sheet.money(split.amountCents), status: t(`splitStatuses.${split.status}`), date: sheet.momentOrNotYet(split.executedAt) }));
  }
  if (payout.totalSplits > payout.splits.length) sheet.text(t('truncated', { shown: payout.splits.length, total: payout.totalSplits }));
}

/** El cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2): lo que suma, lo descontado al liquidar y lo que queda como deuda, con su factura. */
function entityChargeSection(sheet: Sheet, charge: DossierEntityCharge) {
  const { t } = sheet.texts;
  sheet.heading(t('sections.entityCharge'));
  sheet.intro(t('entityChargeIntro'));
  sheet.row('labels.entityChargeReference', entityChargeReference(charge.id));
  sheet.row('labels.entityChargeCreatedAt', sheet.moment(charge.createdAt));
  sheet.row('labels.entityChargeRefunds', String(charge.refunds));
  sheet.row('labels.entityChargeTotal', sheet.money(charge.totalCents));
  sheet.row('labels.entityChargeDeductedAtPayout', sheet.money(charge.deductedCents));
  sheet.row('labels.entityChargeDebt', sheet.money(charge.debtCents));
  // Lo que queda hoy de esa deuda (Sprint 5.20c), si dejó alguna.
  if (charge.debtOutstandingCents !== null) sheet.row('labels.entityChargeDebtOutstanding', sheet.money(charge.debtOutstandingCents));
}

function signaturesSection(sheet: Sheet, signatures: readonly DossierSignature[], payout: DossierPayoutView | null) {
  const { t, role } = sheet.texts;
  sheet.heading(t('sections.signatures'));
  // Una entrega automática o una venta cerrada por el cargo salen sin firmas de la liquidación: se dice, en vez de «aún no hay firmas». Las de la idea de
  // origen, si las hay, van debajo con su tipo.
  if (payout?.autoDeliveredAt) sheet.text(t('autoDeliveryNoSignatures'));
  else if (payout?.closedByChargeAt) sheet.text(t('closedByChargeNoSignatures'));
  else if (payout?.closedByDebtAt) sheet.text(t('closedByDebtNoSignatures'));
  else if (signatures.length === 0) sheet.text(t('empty.signatures'));
  for (const signature of signatures) {
    sheet.bullet(
      t('signatureLine', {
        target: t(`signatureTargets.${signature.target}`),
        role: role(signature.role),
        name: signature.name ?? t('signerUnnamed'),
        date: sheet.moment(signature.signedAt),
        otp: sheet.yesNo(signature.otpVerified)
      }),
      true
    );
    sheet.item(t('signatureHash', { hash: signature.hash }), INDENT);
  }
}

function journalLines(sheet: Sheet, journal: DossierJournal) {
  const { t } = sheet.texts;
  const parts = [t('journal.title', { id: journal.id, date: sheet.moment(journal.occurredAt), kind: t(`journalKinds.${journal.kind}`) })];
  // El rótulo no se separa de su código al saltar de línea («pedido» arriba y el código abajo): van unidos con un espacio duro.
  if (journal.reference) parts.push(t('journal.reference', { reference: journal.reference }).replace(` ${journal.reference}`, () => `\u00a0${journal.reference}`));
  if (journal.reversesId !== null) parts.push(t('journal.reverses', { id: journal.reversesId }));
  // El asiento va con sus apuntes: no se queda su título al pie de una página.
  sheet.item(parts.join(' · '), '', journal.entries.length > 0);
  journal.entries.forEach((entry, index) => sheet.item(`${t(`journal.${entry.direction}`)} · ${t(`accounts.${entry.account}`)} · ${sheet.money(entry.amountCents)}`, INDENT, index < journal.entries.length - 1));
}

function ledgerSection(sheet: Sheet, data: DossierData) {
  const { t } = sheet.texts;
  if (data.scope === 'console') {
    sheet.heading(t('sections.ledger'));
    sheet.intro(t('ledgerIntro.console'));
    if (data.ledger.journals.length === 0) sheet.text(t('empty.ledger'));
    for (const journal of data.ledger.journals) journalLines(sheet, journal);
    if (data.ledger.totalJournals > data.ledger.journals.length) sheet.text(t('truncated', { shown: data.ledger.journals.length, total: data.ledger.totalJournals }));
    // Sin asientos no hay nada que cuadrar: basta con decir que no los hay.
    if (data.ledger.journals.length > 0) sheet.text(data.ledger.unbalanced === 0 ? t('ledgerBalanced', { count: data.ledger.journals.length }) : t('ledgerUnbalanced', { count: data.ledger.unbalanced }));
    return;
  }
  // Para la entidad: lo que entra y sale de lo suyo, sumado por tipo. Las dos cuentas que ve son de pasivo: el haber es una entrada.
  sheet.heading(t('sections.ledgerEntity'));
  sheet.intro(t('ledgerIntro.entity'));
  sheet.intro(t('ledgerIntro.entityGap'));
  // El cargo por las devoluciones descontado al liquidar también sale de la hucha y no estaba en la meta (Sprint 5.20b2): se dice, para que la diferencia cuadre.
  // Solo con la liquidación aprobada: una que espera firmas o una anulada aún no ha descontado nada.
  const approvedPayout = (data.payout?.escrowOutCents ?? null) !== null;
  if (approvedPayout && (data.payout?.entityChargeDeductedCents ?? 0) > 0) sheet.intro(t('ledgerIntro.entityGapCharge'));
  // Y lo descontado de lo que la entidad debía a KORUM (Sprint 5.20c).
  if (approvedPayout && (data.payout?.debtCollectedCents ?? 0) > 0) sheet.intro(t('ledgerIntro.entityGapDebt'));
  if (data.ledger.movementsOmitted) sheet.text(t('movementsOmitted', { total: data.ledger.totalJournals }));
  else if (data.ledger.movements.length === 0) sheet.text(t('empty.movements'));
  for (const movement of data.ledger.movements) {
    const values = {
      // La anulación de lo que añadió la bolsa Matching tiene nombre propio solo en este expediente (en el libro es un contra-asiento).
      kind: movement.kind === 'MATCHING_UNDONE' ? t('matchingUndone') : t(`journalKinds.${movement.kind}`),
      side: t(movement.direction === 'CREDIT' ? 'journal.in' : 'journal.out'),
      account: t(`accounts.${movement.account}`),
      total: sheet.money(movement.totalCents)
    };
    // Lo de la bolsa Matching 2x, sin días ni número: «En toda la campaña · …».
    if (movement.count === null || movement.from === null || movement.to === null) sheet.bullet(t('movementLineUncounted', values));
    else sheet.bullet(t('movementLine', { ...values, count: movement.count, period: movement.from === movement.to ? sheet.day(movement.from) : t('values.period', { from: sheet.day(movement.from), to: sheet.day(movement.to) }) }));
  }
}

function checksSection(sheet: Sheet, data: DossierData) {
  const { t } = sheet.texts;
  if (data.checks.length === 0) return;
  sheet.heading(t(data.scope === 'console' ? 'sections.checks' : 'sections.checksEntity'));
  sheet.intro(t(`checksIntro.${data.scope}`));
  for (const check of data.checks) {
    sheet.bullet(t(`checkLine.${data.scope}`, { what: t(`checks.${check.key}`), record: sheet.money(check.recordCents), ledger: sheet.money(check.ledgerCents), result: t(check.recordCents === check.ledgerCents ? 'checkOk' : 'checkMismatch') }));
  }
}

function emailsSection(sheet: Sheet, data: DossierData) {
  const { t } = sheet.texts;
  sheet.heading(t('sections.emails'));
  sheet.intro(t('emailsIntro'));
  if (data.emails.length === 0) sheet.text(t('empty.emails'));
  for (const group of data.emails) {
    const date = data.scope === 'entity' ? sheet.dayOf : sheet.moment;
    const when = group.count === 1 || date(group.firstAt) === date(group.lastAt) ? date(group.firstAt) : t('values.between', { from: date(group.firstAt), to: date(group.lastAt) });
    sheet.bullet(t('emailLine', { template: sheet.texts.emailTemplate(group.templateKey), status: t(`emailStatuses.${group.status}`), count: group.count, when }));
  }
}

const actorText = (sheet: Sheet, actor: DossierActor): string =>
  // El cargo, con el mismo nombre que en el apartado de firmas y en el idioma del expediente (el rótulo que escribió la entidad solo está en el suyo).
  actor.kind === 'member' ? sheet.texts.t('values.member', { name: actor.name, role: sheet.texts.role(actor.role) }) : sheet.texts.actor(actor.kind);

function targetText(sheet: Sheet, target: DossierAuditRow['target']): string {
  const type = sheet.texts.target(target.type) ?? target.type;
  if (!target.id) return type;
  return target.name ? sheet.texts.t('values.targetNamed', { type, id: target.id, name: target.name }) : sheet.texts.t('values.target', { type, id: target.id });
}

/**
 * Cuándo pasó algo del registro. En el expediente de la entidad, solo el día: un cambio de estado se anota en el instante de la aportación que completa la
 * meta (o del contracargo que la reabre), y esa hora señalaría una aportación. Su panel hace lo mismo con esas filas (`isContributionInstant`). La consola
 * conserva la hora.
 */
const whenOf = (sheet: Sheet, data: DossierData) => (data.scope === 'entity' ? sheet.dayOf : sheet.moment);

function statusChangesSection(sheet: Sheet, data: DossierData) {
  const { t, status, reason } = sheet.texts;
  const changes = data.audit.filter((row) => row.statusChange !== null);
  const date = whenOf(sheet, data);
  sheet.heading(t('sections.statusChanges'));
  if (changes.length === 0) sheet.text(t('empty.statusChanges'));
  for (const row of changes) {
    const change = row.statusChange!;
    const why = change.reason ? t('values.reason', { reason: reason(change.reason) }) : t('values.noReason');
    sheet.bullet(t('statusChangeLine', { date: date(row.occurredAt), from: status(change.from), to: status(change.to), why }));
  }
}

function auditSection(sheet: Sheet, data: DossierData) {
  const { t, action } = sheet.texts;
  sheet.heading(t('sections.audit'));
  sheet.intro(t(`auditIntro.${data.scope}`));
  if (data.audit.length === 0) sheet.text(t('empty.audit'));
  const date = whenOf(sheet, data);
  for (const row of data.audit) {
    sheet.bullet(`${date(row.occurredAt)} · ${action(row.action)}`, true);
    sheet.item(t('auditLine', { who: actorText(sheet, row.actor), about: targetText(sheet, row.target) }), INDENT);
  }
  if (data.auditTruncated) sheet.text(t('auditTruncated', { shown: data.audit.length }));
}

export function buildDossierLines(data: DossierData, texts: DossierTexts, locale: MoneyLocale): PdfLine[] {
  const sheet = new Sheet(locale, texts);
  const { t } = texts;
  sheet.title(t(`title.${data.kind}`));
  sheet.row('labels.reference', data.reference);
  sheet.row('labels.generatedAt', sheet.moment(data.generatedAt));
  sheet.blank();
  sheet.text(t(`intro.${data.scope}`));

  if (data.kind === 'contribution') {
    initiativeBrief(sheet, data);
    contributionSection(sheet, data.contribution);
    termsSection(sheet, data);
  } else if (data.kind === 'initiative') {
    initiativeFull(sheet, data, data.initiative);
    termsSection(sheet, data);
    statusChangesSection(sheet, data);
    if (data.payout) payoutSection(sheet, data, data.payout);
    if (data.entityCharge) entityChargeSection(sheet, data.entityCharge);
    signaturesSection(sheet, data.signatures, data.payout);
  } else {
    initiativeBrief(sheet, data);
    termsSection(sheet, data);
    payoutSection(sheet, data, data.payout);
    if (data.entityCharge) entityChargeSection(sheet, data.entityCharge);
    signaturesSection(sheet, data.signatures, data.payout);
  }
  ledgerSection(sheet, data);
  checksSection(sheet, data);
  emailsSection(sheet, data);
  auditSection(sheet, data);

  sheet.heading(t('sections.notes'));
  sheet.text(t(`notes.personalData.${data.scope}`));
  sheet.text(t('notes.platform'));
  sheet.text(t('notes.times'));
  return sheet.lines;
}

export function renderDossierPdf(data: DossierData, texts: DossierTexts, locale: MoneyLocale): Uint8Array {
  return renderLinesPdf(buildDossierLines(data, texts, locale), dossierPdfOptions(data, texts));
}
