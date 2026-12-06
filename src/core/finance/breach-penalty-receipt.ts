import { formatCents } from '@/core/finance/money';
import { renderLinesPdf, wrapPdfText, type PdfLine } from '@/core/pdf/text-pdf';

/**
 * Justificante de una penalización por incumplimiento (Sprint 5.20c3, decisión 196; condiciones para entidades §7.6). Una penalización es una indemnización:
 * no lleva IVA (art. 78.Tres.1.º de la Ley 37/1992) ni factura, así que la entidad tiene este documento. Dice quién la pone, a quién, por qué iniciativa y
 * motivo, cuánto y hasta cuándo, la explicación de KORUM y lo que queda hoy. Sin datos de personas. Los textos llegan ya traducidos a través de `t`
 * (`panel.payouts.debts.receipt.*`); aquí solo hay maquetación.
 */

export type BreachReceiptTranslator = (key: string, values?: Record<string, string>) => string;

export interface BreachReceiptData {
  reference: string;
  issuerName: string;
  issuerTaxId: string | null;
  entityName: string;
  legalName: string;
  initiativeTitle: string;
  walletEscrowId: string;
  /** El motivo de la lista, ya traducido. */
  reason: string;
  explanation: string;
  amountCents: number;
  outstandingCents: number;
  noticeAt: Date;
  dueAt: Date;
  generatedAt: Date;
  locale: 'es' | 'ca' | 'en';
}

export function buildBreachReceiptLines(data: BreachReceiptData, t: BreachReceiptTranslator): PdfLine[] {
  const money = (cents: number) => formatCents(cents, data.locale);
  const day = (value: Date) => new Intl.DateTimeFormat(data.locale, { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(value);
  const moment = (value: Date) => new Intl.DateTimeFormat(data.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(value);
  const lines: PdfLine[] = [{ style: 'title', text: t('title') }];
  const paragraph = (text: string) => {
    for (const line of wrapPdfText(text)) lines.push({ style: 'body', text: line });
    lines.push({ style: 'body', text: '' });
  };
  const fact = (label: string, value: string) => {
    for (const line of wrapPdfText(`${label}: ${value}`)) lines.push({ style: 'body', text: line });
  };
  paragraph(t('intro', { entity: data.entityName, legalName: data.legalName }));

  lines.push({ style: 'heading', text: t('sections.debt') });
  fact(t('reference'), data.reference);
  fact(t('issuer'), data.issuerTaxId ? `${data.issuerName} (${data.issuerTaxId})` : data.issuerName);
  fact(t('recipient'), data.legalName);
  fact(t('initiative'), `${data.initiativeTitle} (${data.walletEscrowId})`);
  fact(t('reason'), data.reason);
  fact(t('amount'), money(data.amountCents));
  fact(t('vat'), t('vatNone'));
  fact(t('noticeAt'), day(data.noticeAt));
  fact(t('dueAt'), day(data.dueAt));
  fact(t('outstanding'), money(data.outstandingCents));
  lines.push({ style: 'body', text: '' });

  lines.push({ style: 'heading', text: t('sections.explanation') });
  for (const block of data.explanation.split(/\r?\n/)) paragraph(block);

  lines.push({ style: 'heading', text: t('sections.notes') });
  paragraph(t('legal'));
  lines.push({ style: 'body', text: t('generated', { date: moment(data.generatedAt) }) });
  return lines;
}

export function renderBreachReceiptPdf(data: BreachReceiptData, t: BreachReceiptTranslator): Uint8Array {
  return renderLinesPdf(buildBreachReceiptLines(data, t));
}
