import { formatCents } from '@/core/finance/money';
import { renderLinesPdf, wrapPdfText, type PdfLine } from '@/core/pdf/text-pdf';

/**
 * Certificado de saldo cero (Sprint 5.20c3b, decisión 217; condiciones para entidades §15.3). Lo descarga una persona firmante cuando la entidad no debe nada a
 * KORUM ni tiene contracargos abiertos que se le puedan reclamar: dice quién lo emite, a qué entidad y en qué fecha y hora, y avisa de que quien pagó aún puede
 * disputar un cobro ante su banco (lo que pasa entonces depende de si la entidad ya se ha cerrado). Sin datos de personas. Los textos llegan ya traducidos a
 * través de `t` (`panel.settings.exit.certificatePdf.*`); aquí solo hay maquetación.
 */

export type ZeroBalanceTranslator = (key: string, values?: Record<string, string>) => string;

export interface ZeroBalanceCertificateData {
  issuerName: string;
  issuerTaxId: string | null;
  entityName: string;
  legalName: string;
  /** El NIF de la entidad, si lo tiene en su alta. */
  entityTaxId: string | null;
  /** El momento en que se ha comprobado que no queda nada pendiente: es la fecha que certifica. */
  asOf: Date;
  locale: 'es' | 'ca' | 'en';
}

export function buildZeroBalanceCertificateLines(data: ZeroBalanceCertificateData, t: ZeroBalanceTranslator): PdfLine[] {
  const moment = (value: Date) => new Intl.DateTimeFormat(data.locale, { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(value);
  const lines: PdfLine[] = [{ style: 'title', text: t('title') }];
  const paragraph = (text: string) => {
    for (const line of wrapPdfText(text)) lines.push({ style: 'body', text: line });
    lines.push({ style: 'body', text: '' });
  };
  const fact = (label: string, value: string) => {
    for (const line of wrapPdfText(`${label}: ${value}`)) lines.push({ style: 'body', text: line });
  };
  paragraph(t('intro', { date: moment(data.asOf), legalName: data.legalName, entity: data.entityName }));

  lines.push({ style: 'heading', text: t('sections.facts') });
  fact(t('issuer'), data.issuerTaxId ? `${data.issuerName} (${data.issuerTaxId})` : data.issuerName);
  fact(t('entity'), data.legalName === data.entityName ? data.legalName : `${data.legalName} (${data.entityName})`);
  if (data.entityTaxId) fact(t('taxId'), data.entityTaxId);
  fact(t('asOf'), moment(data.asOf));
  fact(t('debt'), formatCents(0, data.locale));
  fact(t('cases'), t('casesNone'));
  lines.push({ style: 'body', text: '' });

  lines.push({ style: 'heading', text: t('sections.notes') });
  paragraph(t('dispute'));
  lines.push({ style: 'body', text: t('generated', { date: moment(data.asOf) }) });
  return lines;
}

export function renderZeroBalanceCertificatePdf(data: ZeroBalanceCertificateData, t: ZeroBalanceTranslator): Uint8Array {
  return renderLinesPdf(buildZeroBalanceCertificateLines(data, t));
}
