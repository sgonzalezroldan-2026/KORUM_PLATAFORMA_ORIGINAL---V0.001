import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';
import { resolutionLines } from '@/core/finance/chargeback-review-rules';
import { negatedLines, payoutInvoiceLines, purchaseInvoiceStep, totalsOf, vatIncludedLine, vatOnTopLine } from '@/core/finance/invoice-lines';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { validateJournal } from '@/core/finance/ledger-validation';
import { donationOrTicketPayinLines, payoutApprovalLines, sponsorshipPayinLines } from '@/core/finance/payment-journals';
import { feeOfPayin, splitVatIncluded } from '@/core/finance/vat';
import { buildInvoiceDocumentLines, renderInvoiceDocumentPdf, type InvoiceDocumentData } from '@/core/tax/invoice-document';
import { purchaseInvoicePath, readPurchaseInvoiceLink, signPurchaseInvoiceLink } from '@/core/tax/purchase-invoice-link';
import { invoiceBlock } from '@/services/email/templates/invoice-block';
import { createEmailFormatters, createEmailTranslator } from '@/services/email/templates/translator';

/**
 * Sprint 5.20b (decisiones 21, 50 y 181 a 183): facturas completas a la entidad, simplificadas a quien compra y sus rectificativas, siempre al céntimo con su
 * asiento. Aquí, las piezas puras; el recorrido con la base de datos está en las pruebas de integración de facturas.
 */

const ORG = 'org-facturas';
const SCOPE = { organizationId: ORG, initiativeId: 7 };
const SECRET = 'secreto-de-documentos-de-pruebas-0123456789';

const credited = (lines: readonly JournalLine[], account: JournalLine['account']) => lines.filter((line) => line.account === account && line.direction === 'CREDIT').reduce((sum, line) => sum + line.amountCents, 0);

/** Pinta los rectángulos del QR del PDF en una imagen (4 píxeles por módulo y 4 módulos de margen) y la lee con jsQR. */
function decodePdfQr(pdf: string): string | null {
  const drawing = pdf.slice(pdf.indexOf('q\n0 0 0 rg\n'), pdf.indexOf('\nf\nQ'));
  const rects = [...drawing.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re/g)].map((match) => match.slice(1, 5).map(Number) as [number, number, number, number]);
  const cell = rects[0]![3];
  const left = Math.min(...rects.map(([x]) => x));
  const top = Math.max(...rects.map(([, y, , h]) => y + h));
  const modules = Math.round((Math.max(...rects.map(([x, , w]) => x + w)) - left) / cell);
  const scale = 4;
  const side = (modules + 8) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (const [x, y, w, h] of rects) {
    const row = Math.round((top - (y + h)) / cell);
    const first = Math.round((x - left) / cell);
    for (let column = first; column < first + Math.round(w / cell); column += 1) {
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const offset = (((row + 4) * scale + dy) * side + (column + 4) * scale + dx) * 4;
          pixels[offset] = 0;
          pixels[offset + 1] = 0;
          pixels[offset + 2] = 0;
        }
      }
    }
  }
  return jsQR(pixels, side, side)?.data ?? null;
}

describe('QA-FIS11 · la factura de una liquidación tiene una línea por importe retenido, igual que su asiento', () => {
  const retained = { bracketFeeCents: 14_440, maintFeeCents: 2_500, gatewayInGoalCents: 7_860 };

  it('tres líneas con el IVA dentro, cada una partida como en el libro', () => {
    const lines = payoutInvoiceLines(retained);
    expect(lines.map((line) => line.kind)).toEqual(['BRACKET_FEE', 'MAINTENANCE_FEE', 'GATEWAY_FEE']);
    for (const line of lines) {
      expect(line.baseAmountCents + line.taxAmountCents).toBe(line.totalAmountCents);
      expect(line.taxRateBps).toBe(2100);
      expect(splitVatIncluded(line.totalAmountCents)).toEqual({ baseCents: line.baseAmountCents, vatCents: line.taxAmountCents });
    }
    expect(totalsOf(lines).totalAmountCents).toBe(14_440 + 2_500 + 7_860);
  });

  it('una cuota por importe: la factura suma lo mismo que las cuentas del asiento de la aprobación', () => {
    const journal = payoutApprovalLines(SCOPE, { raisedCents: 583_300, netPaidCents: 558_500, bracketFeeCents: 14_440, maintFeeCents: 2_500, gatewayInGoalCents: 7_860, entityChargeDeductedCents: 0, debtCollected: { ORG_CHARGES_RECEIVABLE: 0, ORG_CLAIMS_RECEIVABLE: 0, ORG_BREACH_RECEIVABLE: 0 } });
    expect(() => validateJournal({ idempotencyKey: 'test:factura', kind: 'PAYOUT_APPROVAL', description: 'Prueba de la factura', organizationId: ORG, initiativeId: SCOPE.initiativeId, lines: journal })).not.toThrow();
    const totals = totalsOf(payoutInvoiceLines(retained));
    expect(totals.taxAmountCents).toBe(credited(journal, 'TAX_PAYABLE_VAT'));
    expect(totals.baseAmountCents).toBe(credited(journal, 'KORUM_REVENUE_BRACKET') + credited(journal, 'KORUM_REVENUE_MAINTENANCE') + credited(journal, 'GATEWAY_FEES_RECOVERED'));
  });

  it('lo que vale 0 no lleva línea, y sin nada retenido no hay factura', () => {
    expect(payoutInvoiceLines({ bracketFeeCents: 0, maintFeeCents: 0, gatewayInGoalCents: 1_200 }).map((line) => line.kind)).toEqual(['GATEWAY_FEE']);
    expect(payoutInvoiceLines({ bracketFeeCents: 0, maintFeeCents: 0, gatewayInGoalCents: 0 })).toEqual([]);
  });

  it('la gestión de un comercio lleva el IVA encima, y la rectificativa que la anula es la misma en negativo', () => {
    const line = vatOnTopLine('SPONSOR_FEE', 3_750, 2100);
    expect(line).toEqual({ kind: 'SPONSOR_FEE', baseAmountCents: 3_750, taxRateBps: 2100, taxAmountCents: 788, totalAmountCents: 4_538 });
    expect(negatedLines([line])[0]).toEqual({ kind: 'SPONSOR_FEE', baseAmountCents: -3_750, taxRateBps: 2100, taxAmountCents: -788, totalAmountCents: -4_538 });
  });

  it('la rectificativa de una factura leída de la base solo copia los importes de sus líneas, nunca su id, su factura ni su posición', () => {
    const stored = { id: 3, invoiceId: 3, position: 1, ...vatOnTopLine('SPONSOR_FEE', 1_500, 2100) };
    expect(negatedLines([stored])).toEqual([{ kind: 'SPONSOR_FEE', baseAmountCents: -1_500, taxRateBps: 2100, taxAmountCents: -315, totalAmountCents: -1_815 }]);
  });
});

describe('QA-FIS11 · la factura simplificada de una compra sigue a su libro mayor', () => {
  const fee = vatIncludedLine('DIGITAL_FEE', 55);
  const ledger = { baseCents: fee.baseAmountCents, vatCents: fee.taxAmountCents };
  const none = { baseCents: 0, vatCents: 0 };

  it('al cobrar: la simplificada por lo que cobró KORUM (0,55 € = 0,45 € + 0,10 €)', () => {
    expect(fee).toMatchObject({ baseAmountCents: 45, taxAmountCents: 10, totalAmountCents: 55 });
    expect(purchaseInvoiceStep('DIGITAL_FEE', ledger, none, false, true)).toEqual({ action: 'ISSUE', line: fee });
  });

  it('una compra anterior al sprint (sin simplificada) no recibe ninguna al deshacerse', () => {
    expect(purchaseInvoiceStep('DIGITAL_FEE', { baseCents: 0, vatCents: 0 }, none, false, false)).toEqual({ action: 'NONE' });
    expect(purchaseInvoiceStep('DIGITAL_FEE', ledger, none, false, false)).toEqual({ action: 'NONE' });
  });

  it('devolver: rectificativa por la diferencia; anular la devolución: rectificativa en positivo; sin cambios, nada', () => {
    const refunded = purchaseInvoiceStep('DIGITAL_FEE', none, ledger, true, false);
    expect(refunded).toEqual({ action: 'RECTIFY', line: { kind: 'DIGITAL_FEE', baseAmountCents: -45, taxRateBps: 2100, taxAmountCents: -10, totalAmountCents: -55 } });
    const partial = splitVatIncluded(27);
    const afterPartial = { baseCents: 45 - partial.baseCents, vatCents: 10 - partial.vatCents };
    expect(purchaseInvoiceStep('DIGITAL_FEE', afterPartial, ledger, true, false)).toEqual({ action: 'RECTIFY', line: { kind: 'DIGITAL_FEE', baseAmountCents: -partial.baseCents, taxRateBps: 2100, taxAmountCents: -partial.vatCents, totalAmountCents: -27 } });
    expect(purchaseInvoiceStep('DIGITAL_FEE', ledger, afterPartial, true, false)).toMatchObject({ action: 'RECTIFY', line: { totalAmountCents: 27 } });
    expect(purchaseInvoiceStep('DIGITAL_FEE', ledger, ledger, true, true)).toEqual({ action: 'NONE' });
  });

  it('nunca deja lo facturado en negativo ni una cuota de otro signo que su base', () => {
    expect(purchaseInvoiceStep('DIGITAL_FEE', { baseCents: -1, vatCents: 0 }, ledger, true, false)).toEqual({ action: 'NONE' });
    expect(purchaseInvoiceStep('DIGITAL_FEE', { baseCents: 40, vatCents: 11 }, ledger, true, false)).toEqual({ action: 'NONE' });
  });
});

describe('QA-FIS11 · la gestión de un cobro y el cierre de un contracargo perdido (N41)', () => {
  it('lee la gestión con su cuota de un cobro de entradas, de Mi Hucha y de un comercio; una donación no tiene', () => {
    const ticket = donationOrTicketPayinLines(SCOPE, { type: 'TICKET', amountCents: 500, guaranteeCents: 0, serviceFeeCents: 55, totalChargedCents: 555 });
    expect(feeOfPayin('TICKET', ticket)).toEqual({ account: 'KORUM_REVENUE_TICKET_FEE', baseCents: 45, vatCents: 10 });
    const sponsor = sponsorshipPayinLines(SCOPE, { sponsorId: 3, amountCents: 25_000, entityVatCents: 0, feeCents: 3_750, vatCents: 788, totalChargedCents: 29_538, toMatchingPool: false });
    expect(feeOfPayin('SPONSORSHIP', sponsor)).toEqual({ account: 'KORUM_REVENUE_SPONSOR_FEE', baseCents: 3_750, vatCents: 788 });
    const donation = donationOrTicketPayinLines(SCOPE, { type: 'DONATION', amountCents: 2_500, guaranteeCents: 180, serviceFeeCents: 0, totalChargedCents: 2_680 });
    expect(feeOfPayin('DONATION', donation)).toBeNull();
  });

  it('lo asume KORUM: la gestión y su cuota dejan de ser ingreso y la pérdida es solo el resto', () => {
    const lines = resolutionLines({ outcome: 'ASSUMED_BY_KORUM', amountCents: 555, claimedCents: 0, organizationId: ORG, fee: { account: 'KORUM_REVENUE_TICKET_FEE', baseCents: 45, vatCents: 10 } });
    expect(lines).toEqual([
      { account: 'KORUM_REVENUE_TICKET_FEE', direction: 'DEBIT', amountCents: 45, organizationId: ORG },
      { account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: 10, organizationId: ORG },
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 500, organizationId: ORG },
      { account: 'CHARGEBACKS_IN_REVIEW', direction: 'CREDIT', amountCents: 555, organizationId: ORG }
    ]);
  });

  it('se reclama a la entidad lo que llegó a la campaña; la gestión sale de lo que asume KORUM; ganado, no se toca nada', () => {
    const claimed = resolutionLines({ outcome: 'CLAIMED_FROM_ENTITY', amountCents: 555, claimedCents: 500, organizationId: ORG, fee: { account: 'KORUM_REVENUE_TICKET_FEE', baseCents: 45, vatCents: 10 } });
    expect(claimed.find((line) => line.account === 'CHARGEBACK_LOSSES')).toBeUndefined();
    expect(claimed.filter((line) => line.direction === 'DEBIT').reduce((sum, line) => sum + line.amountCents, 0)).toBe(555);
    const won = resolutionLines({ outcome: 'WON', amountCents: 555, claimedCents: 0, organizationId: ORG, fee: { account: 'KORUM_REVENUE_TICKET_FEE', baseCents: 45, vatCents: 10 } });
    expect(won.map((line) => line.account)).toEqual(['PSP_CLEARING', 'CHARGEBACKS_IN_REVIEW']);
  });
});

describe('QA-FIS11 · el enlace a la factura del recibo', () => {
  it('abre solo la compra que firma, y nada con otra firma, otra compra u otro dominio', () => {
    const token = signPurchaseInvoiceLink(SECRET, 4_321);
    expect(readPurchaseInvoiceLink(SECRET, token)).toBe(4_321);
    expect(readPurchaseInvoiceLink('otro-secreto-de-pruebas-0123456789abcdef', token)).toBeNull();
    expect(readPurchaseInvoiceLink(SECRET, token.replace(/^4321/, '4322'))).toBeNull();
    expect(readPurchaseInvoiceLink(SECRET, `${token}0`)).toBeNull();
    expect(readPurchaseInvoiceLink(SECRET, '4321.')).toBeNull();
    expect(() => signPurchaseInvoiceLink(SECRET, 0)).toThrow(RangeError);
    expect(purchaseInvoicePath(token, 'ca')).toBe(`/api/factura?t=${token}&lang=ca`);
  });
});

const ISSUED = new Date('2026-12-03T10:00:00Z');
const simplified: InvoiceDocumentData = {
  invoiceNumber: 'FS-2026-000001',
  invoiceType: 'F2',
  issuedAt: ISSUED,
  issuer: { name: 'KORUM Plataforma SL', taxId: 'B12345674', address: 'Calle Mayor 1, 08001 Barcelona' },
  recipient: null,
  recipientPurged: false,
  rectifies: null,
  concept: 'Gastos de gestión digital · Festival de primavera',
  lines: [{ kind: 'DIGITAL_FEE', baseAmountCents: 45, taxRateBps: 2100, taxAmountCents: 10, totalAmountCents: 55 }],
  baseAmountCents: 45,
  taxAmountCents: 10,
  totalAmountCents: 55,
  verifactuQrUrl: null
};
const texts = (key: string, values?: Record<string, string>) => `${key}${values ? JSON.stringify(values) : ''}`;

describe('QA-FIS11 y QA-FIS12 · el PDF de la factura', () => {
  it('la simplificada dice «IVA incluido» y no tiene destinatario', () => {
    const lines = buildInvoiceDocumentLines({ invoices: [simplified], note: 'purchase', generatedAt: ISSUED, locale: 'es' }, texts).map((line) => line.text);
    expect(lines).toContain('title.F2');
    expect(lines.some((line) => line.includes('vatIncluded'))).toBe(true);
    expect(lines).not.toContain('recipient');
    expect(lines).toContain('note.purchase');
  });

  it('la completa lleva el destinatario con su NIF y su domicilio; borrado el plazo, lo dice', () => {
    const complete: InvoiceDocumentData = { ...simplified, invoiceNumber: 'FAC-2026-000001', invoiceType: 'F1', recipient: { name: 'AMPA Escola del Mar', taxId: 'G08451290', address: 'Carrer del Mar 3, 08003 Barcelona, Barcelona' }, lines: [{ kind: 'BRACKET_FEE', baseAmountCents: 11_934, taxRateBps: 2100, taxAmountCents: 2_506, totalAmountCents: 14_440 }], baseAmountCents: 11_934, taxAmountCents: 2_506, totalAmountCents: 14_440 };
    const lines = buildInvoiceDocumentLines({ invoices: [complete], note: 'payout', generatedAt: ISSUED, locale: 'es' }, texts).map((line) => line.text);
    expect(lines).toContain('recipient');
    expect(lines).toContain('AMPA Escola del Mar');
    expect(lines).toContain('taxId: G08451290');
    expect(lines.some((line) => line.includes('vatIncluded'))).toBe(false);
    const purged = buildInvoiceDocumentLines({ invoices: [{ ...complete, recipient: { name: null, taxId: null, address: null }, recipientPurged: true }], note: 'payout', generatedAt: ISSUED, locale: 'es' }, texts).map((line) => line.text);
    expect(purged).toContain('recipientPurged');
    expect(purged).not.toContain('taxId: G08451290');
  });

  it('una rectificativa identifica la factura que corrige, y la compra lleva todas en un mismo PDF', () => {
    const rectification: InvoiceDocumentData = { ...simplified, invoiceNumber: 'RFS-2026-000001', invoiceType: 'R5', rectifies: { invoiceNumber: 'FS-2026-000001', issuedAt: ISSUED }, lines: [{ kind: 'DIGITAL_FEE', baseAmountCents: -45, taxRateBps: 2100, taxAmountCents: -10, totalAmountCents: -55 }], baseAmountCents: -45, taxAmountCents: -10, totalAmountCents: -55 };
    const lines = buildInvoiceDocumentLines({ invoices: [simplified, rectification], note: 'purchase', generatedAt: ISSUED, locale: 'es' }, texts).map((line) => line.text);
    expect(lines.filter((line) => line.startsWith('title.'))).toEqual(['title.F2', 'title.R5']);
    expect(lines.some((line) => line.startsWith('rectifies') && line.includes('FS-2026-000001'))).toBe(true);
    const pdf = Buffer.from(renderInvoiceDocumentPdf({ invoices: [simplified, rectification], note: 'purchase', generatedAt: ISSUED, locale: 'es' }, texts)).toString('latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf).toContain('RFS-2026-000001');
  });

  it('Sprint 5.23: una factura enviada a la AEAT lleva al principio el QR tributario en vectores, con «QR tributario:» encima y la leyenda debajo', () => {
    const url = 'https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674&numserie=FS-2026-000001&fecha=03-12-2026&importe=0.55';
    const sent: InvoiceDocumentData = { ...simplified, verifactuQrUrl: url };
    const lines = buildInvoiceDocumentLines({ invoices: [sent], note: 'purchase', generatedAt: ISSUED, locale: 'ca' }, texts);
    expect(lines.slice(0, 4).map((line) => line.style)).toEqual(['body', 'qr', 'body', 'body']);
    expect(lines.slice(0, 3).map((line) => line.text)).toEqual(['qrTitle', url, 'verifactu']);
    expect(lines[0]?.keepWithNext && lines[1]?.keepWithNext).toBe(true);
    const qr = lines[1]?.qr;
    expect(qr && qr.size >= 21 && qr.data.length === qr.size * qr.size).toBe(true);
    // Los tres patrones de posición del QR: la esquina superior izquierda es negra.
    expect(qr?.data[0]).toBe(1);
    const pdf = Buffer.from(renderInvoiceDocumentPdf({ invoices: [sent], note: 'purchase', generatedAt: ISSUED, locale: 'es' }, texts)).toString('latin1');
    expect(pdf).toMatch(/q\n0 0 0 rg\n[\d. ]+ re\n/);
    expect(pdf).toContain('\nf\nQ');
    // Lo dibujado se lee con un lector de QR de verdad y da la dirección de la factura (también la orientación: el PDF cuenta la altura desde abajo).
    expect(decodePdfQr(pdf)).toBe(url);
    // Sin envío, ni QR ni leyenda, y el PDF no dibuja nada.
    const plain = buildInvoiceDocumentLines({ invoices: [simplified], note: 'purchase', generatedAt: ISSUED, locale: 'es' }, texts).map((line) => line.text);
    expect(plain).not.toContain('qrTitle');
    expect(plain).not.toContain('verifactu');
    expect(Buffer.from(renderInvoiceDocumentPdf({ invoices: [simplified], note: 'purchase', generatedAt: ISSUED, locale: 'es' }, texts)).toString('latin1')).not.toContain(' re\n');
  });

  it('el tipo de IVA se escribe como en cada idioma', () => {
    const rate = (locale: 'es' | 'en') => buildInvoiceDocumentLines({ invoices: [simplified], note: 'purchase', generatedAt: ISSUED, locale }, texts).find((line) => line.text.startsWith('tax{'))?.text;
    expect(rate('es')).toContain('"rate":"21 %"');
    expect(rate('en')).toContain('"rate":"21%"');
  });
});

describe('QA-FIS11 · el bloque de la factura en el email del recibo', () => {
  const context = { t: createEmailTranslator('es'), ...createEmailFormatters('es') };
  const url = 'https://korum.example/api/factura?t=1.abc&lang=es';

  it('emitida: número, línea con el IVA incluido, base, cuota y el enlace al PDF', () => {
    const block = invoiceBlock({ status: 'ISSUED', invoiceNumber: 'FS-2026-000001', issuedAt: ISSUED, issuerName: 'KORUM Plataforma SL', issuerTaxId: 'B12345674', lines: [{ kind: 'DIGITAL_FEE', totalAmountCents: 55 }], baseAmountCents: 45, taxAmountCents: 10, totalAmountCents: 55, rectifiedCents: 0, url, verifactuQrUrl: null }, context);
    expect(block.verifactu).toBeUndefined();
    expect(block.facts.map((fact) => fact.label)).toEqual(['Factura', 'Gastos de gestión digital (IVA incluido)', 'Base imponible', 'Cuota de IVA (21 %)']);
    expect(block.facts[0]?.value).toContain('FS-2026-000001');
    expect(block.note).toContain('B12345674');
    expect(block.link.url).toBe(url);
  });

  it('con devoluciones dice cuánto se rectificó; pendiente, que se está preparando con el mismo enlace', () => {
    const rectified = invoiceBlock({ status: 'ISSUED', invoiceNumber: 'FS-2026-000001', issuedAt: ISSUED, issuerName: null, issuerTaxId: null, lines: [{ kind: 'PLEDGE_FEE', totalAmountCents: 25 }], baseAmountCents: 21, taxAmountCents: 4, totalAmountCents: 25, rectifiedCents: -25, url, verifactuQrUrl: null }, context);
    expect(rectified.facts.at(-1)).toEqual({ label: 'Rectificada por devoluciones', value: context.formatMoney(-25) });
    const pending = invoiceBlock({ status: 'PENDING', url }, context);
    expect(pending.facts).toEqual([]);
    expect(pending.note).toMatch(/preparando/);
    expect(pending.link.url).toBe(url);
  });

  it('Sprint 5.23: enviada a la AEAT, lleva «QR tributario:», la leyenda en castellano (también en catalán), el aviso del adjunto y el enlace para comprobarla', () => {
    const qrUrl = 'https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B12345674&numserie=FS-2026-000001&fecha=03-12-2026&importe=0.55';
    const invoice = { status: 'ISSUED' as const, invoiceNumber: 'FS-2026-000001', issuedAt: ISSUED, issuerName: 'KORUM Plataforma SL', issuerTaxId: 'B12345674', lines: [{ kind: 'DIGITAL_FEE', totalAmountCents: 55 }], baseAmountCents: 45, taxAmountCents: 10, totalAmountCents: 55, rectifiedCents: 0, url, verifactuQrUrl: qrUrl };
    const catalan = invoiceBlock(invoice, { t: createEmailTranslator('ca'), ...createEmailFormatters('ca') });
    expect(catalan.verifactu).toEqual({ title: 'QR tributario:', legend: 'Factura verificable en la sede electrónica de la AEAT', attached: expect.stringContaining('QR tributari'), link: { label: expect.stringContaining('AEAT'), url: qrUrl } });
  });
});
