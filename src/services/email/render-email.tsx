import { render } from '@react-email/render';
import { InvalidPayloadError, TEMPLATE_CATALOG } from './templates/catalog';
import type { EmailContent, EmailInvoice, TemplateContext } from './templates/email-content';
import { invoiceBlock } from './templates/invoice-block';
import { EmailLayout } from './templates/email-layout';
import { buildPublicUrl, createEmailFormatters, createEmailTranslator, type EmailLocale } from './templates/translator';
import type { EmailAttachment } from './email-provider';
import { buildQrAttachment } from './templates/ticket-assets';

/**
 * Compone un email completo (asunto, HTML, texto plano y adjuntos) a partir de una plantilla del catálogo y su payload. Es una función
 * pura salvo por el QR (que se genera aquí): no lee la base de datos. Quien llama le da ya resueltas la entidad y la iniciativa
 * (`outbox-context.ts`), así que se puede probar sin base de datos y previsualizar en desarrollo.
 */

const FOOTER_KEYS = { transactional: 'common.footerTransactional', organization: 'common.footerOrganization', account: 'common.footerAccount', reminder: 'common.footerReminder', superadmin: 'common.footerSuperadmin' } as const;

export class UnknownTemplateError extends Error {
  constructor(templateKey: string) {
    super(`No existe la plantilla de email «${templateKey}».`);
    this.name = 'UnknownTemplateError';
  }
}

export interface RenderEmailInput {
  templateKey: string;
  locale: EmailLocale;
  payload: unknown;
  createdAt: Date;
  /** Cuándo se envía (por defecto, `createdAt`): lo que depende del momento, como el avance de una campaña, se cuenta con esta hora (Sprint 5.25a). */
  sentAt?: Date;
  appUrl: string;
  organization?: TemplateContext['organization'];
  initiative?: TemplateContext['initiative'];
  qrSecret?: string;
  /** Ruta de la baja de los recordatorios de quien lo recibe, si la plantilla la lleva (Sprint 5.25d). */
  reminderOptOutPath?: string;
  /** Factura simplificada de la compra, si la plantilla la lleva (Sprint 5.20b): la lee quien envía (`outbox-context.ts`). */
  invoice?: EmailInvoice;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  attachments: EmailAttachment[];
  /** Nombre de la entidad para el remitente «{Entidad} vía KORUM». */
  senderName: string | undefined;
}

/** Texto plano equivalente: mismo contenido y orden que el HTML, sin adornos. */
export function toPlainText(content: EmailContent, footer: { footer: string; platform: string }): string {
  const blocks = [content.title, ...content.paragraphs];
  if (content.highlight) blocks.push(`${content.highlight.label}: ${content.highlight.value}`);
  if (content.facts.length > 0) blocks.push(content.facts.map((fact) => `${fact.label}: ${fact.value}`).join('\n'));
  if (content.button) blocks.push(`${content.button.label}: ${content.button.url}`);
  if (content.links && content.links.length > 0) blocks.push(content.links.map((link) => `${link.label}: ${link.url}`).join('\n'));
  if (content.invoice) {
    blocks.push([content.invoice.title, ...content.invoice.facts.map((fact) => `${fact.label}: ${fact.value}`)].join('\n'));
    blocks.push(content.invoice.note, `${content.invoice.link.label}: ${content.invoice.link.url}`);
    const verifactu = content.invoice.verifactu;
    if (verifactu) blocks.push([verifactu.title, verifactu.legend, verifactu.attached, `${verifactu.link.label}: ${verifactu.link.url}`].join('\n'));
  }
  if (content.footnote) blocks.push(content.footnote);
  if (content.unsubscribe) blocks.push(`${content.unsubscribe.label}: ${content.unsubscribe.url}`);
  blocks.push('--', footer.footer, footer.platform);
  return `${blocks.join('\n\n')}\n`;
}

/** El QR tributario de la factura como PNG adjunto (pocos KB), si la factura se envía a la AEAT. */
async function verifactuAttachment(content: EmailContent, invoice: EmailInvoice | undefined): Promise<EmailAttachment[]> {
  if (!content.invoice?.verifactu || invoice?.status !== 'ISSUED' || !invoice.verifactuQrUrl) return [];
  return [await buildQrAttachment(invoice.verifactuQrUrl, `qr-tributario-${invoice.invoiceNumber}.png`)];
}

export async function renderEmail(input: RenderEmailInput): Promise<RenderedEmail> {
  const template = TEMPLATE_CATALOG.get(input.templateKey);
  if (!template) throw new UnknownTemplateError(input.templateKey);

  const t = createEmailTranslator(input.locale);
  const context: TemplateContext = {
    locale: input.locale,
    t,
    ...createEmailFormatters(input.locale),
    url: (path) => buildPublicUrl(input.appUrl, input.locale, path),
    createdAt: input.createdAt,
    sentAt: input.sentAt ?? input.createdAt,
    ...(input.organization ? { organization: input.organization } : {}),
    ...(input.initiative ? { initiative: input.initiative } : {}),
    ...(input.qrSecret ? { qrSecret: input.qrSecret } : {}),
    ...(input.reminderOptOutPath ? { reminderOptOutPath: input.reminderOptOutPath } : {})
  };
  const built = await template.build(input.payload, context);
  const content: EmailContent = template.invoice && input.invoice ? { ...built, invoice: invoiceBlock(input.invoice, context) } : built;

  const labels = {
    tagline: t('common.tagline'),
    buttonFallback: t('common.buttonFallback'),
    footer: t(FOOTER_KEYS[content.footer], { organization: input.organization?.name ?? '' }),
    platform: t('common.footerPlatform'),
    logoLabel: t('common.logoLabel')
  };
  const html = await render(<EmailLayout content={content} labels={labels} locale={input.locale} />);
  return {
    subject: content.subject,
    html,
    text: toPlainText(content, labels),
    attachments: [...(content.attachments ?? []), ...(await verifactuAttachment(content, input.invoice))],
    senderName: input.organization && template.sender !== 'platform' ? t('common.senderName', { organization: input.organization.name }) : undefined
  };
}

export { InvalidPayloadError };
