import { z } from 'zod';
import { buildPassQrPayload, signPassView } from '@/core/ticketing/qr-signature';
import type { EmailContent, TemplateDefinition } from './email-content';
import { initiativeOf, organizationOf } from './template-guards';
import { accountLink, initiativeUrl, openCampaignProgress, paymentHelpLink, shareButton } from './supporter-links';
import { buildCalendarAttachment, buildQrAttachment } from './ticket-assets';

/**
 * Emails de dinero y de entradas: recibo, entrada, reembolso y firma pendiente. Los textos están en `messages/*.json`
 * (espacio `email`); aquí solo se decide qué datos van en cada uno.
 */

const centsSchema = z.number().int().nonnegative();
/** Versión de las condiciones aceptada con la casilla del pago (Sprint 5.15, decisión 48). Falta en los pagos anteriores, que no tenían casilla. */
export const termsVersionSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/).optional();

const receiptPayload = z.object({
  initiativeId: z.number().int().positive(),
  amountCents: centsSchema,
  guaranteeCents: centsSchema,
  totalCents: centsSchema,
  reference: z.string().min(1).max(64),
  groupName: z.string().max(120).nullable().optional(),
  /** La entidad tiene Ley 49/2002 verificada: el recibo habla del certificado fiscal en lugar del justificante nominativo. */
  fiscalCertificate: z.boolean(),
  termsVersion: termsVersionSchema
});

export const contributionReceipt: TemplateDefinition<z.infer<typeof receiptPayload>> = {
  schema: receiptPayload,
  needs: 'initiative',
  build(payload, context) {
    const { t } = context;
    const initiative = initiativeOf(context, 'contribution.receipt');
    const organization = organizationOf(context, 'contribution.receipt');
    const facts = [{ label: t('receipt.contribution'), value: context.formatMoney(payload.amountCents) }];
    if (payload.guaranteeCents > 0) facts.push({ label: t('receipt.voluntary'), value: context.formatMoney(payload.guaranteeCents) });
    facts.push({ label: t('receipt.total'), value: context.formatMoney(payload.totalCents) });
    if (payload.groupName) facts.push({ label: t('receipt.group'), value: payload.groupName });
    facts.push({ label: t('receipt.holder'), value: organization.legalName }, { label: t('receipt.reference'), value: payload.reference });
    if (payload.termsVersion) facts.push({ label: t('receipt.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) });
    // Mientras la campaña recauda sin haber llegado, el recibo dice lo que falta y el botón invita a compartirla (Sprint 5.25a, R-04; decisión del promotor
    // del 2026-12-14: un único botón, WhatsApp mientras recauda). Conseguida o cerrada, el botón vuelve a ser «Ver la iniciativa».
    const progress = openCampaignProgress(initiative, context.sentAt);
    const viewLink = { label: t('receipt.cta'), url: initiativeUrl(context, organization, initiative) };
    return {
      subject: t('receipt.subject', { initiative: initiative.title }),
      preheader: t('receipt.preheader'),
      title: t('receipt.title'),
      // Lo que aplica a esta donación (primeras capas §2): el soporte duradero de lo aceptado con la casilla.
      paragraphs: [
        t('receipt.body', { amount: context.formatMoney(payload.amountCents), initiative: initiative.title, organization: organization.name }),
        ...(progress ? [t('supporterShare.progress', { pct: progress.pct, missing: context.formatMoney(progress.missingCents), days: progress.days })] : []),
        t('receipt.summaryDonation'),
        t(payload.fiscalCertificate ? 'receipt.fiscalCertificate' : 'receipt.fiscalReceipt'),
        t('supporterShare.accountLine')
      ],
      facts,
      button: progress ? shareButton(context, organization, initiative) : viewLink,
      links: [...(progress ? [viewLink] : []), accountLink(context), paymentHelpLink(context, organization, payload.reference)],
      footer: 'transactional'
    };
  }
};

const ticketPayload = z.object({
  passUuid: z.uuid(),
  serialCode: z.string().min(1).max(40),
  initiativeId: z.number().int().positive(),
  quantity: z.number().int().positive(),
  termsVersion: termsVersionSchema
});

export const ticketPass: TemplateDefinition<z.infer<typeof ticketPayload>> = {
  schema: ticketPayload,
  needs: 'initiative',
  invoice: true,
  async build(payload, context) {
    const { t } = context;
    const initiative = initiativeOf(context, 'ticket.pass');
    const organization = organizationOf(context, 'ticket.pass');
    if (!context.qrSecret) throw new Error('La entrada necesita QR_HMAC_SECRET para componer su código QR.');
    const facts = [
      { label: t('ticket.serial'), value: payload.serialCode },
      { label: t('ticket.quantity'), value: t('common.quantity', { count: payload.quantity }) },
      { label: t('ticket.date'), value: context.formatDateTime(initiative.closesAt) }
    ];
    if (initiative.ticketVenue) facts.push({ label: t('ticket.venue'), value: initiative.ticketVenue });
    if (payload.termsVersion) facts.push({ label: t('receipt.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) });

    const attachments = [
      await buildQrAttachment(buildPassQrPayload(context.qrSecret, payload.passUuid), `${payload.serialCode}.png`),
      buildCalendarAttachment({ uid: payload.passUuid, summary: initiative.title, location: initiative.ticketVenue, date: initiative.closesAt, stamp: context.createdAt, filename: `${payload.serialCode}.ics` })
    ];

    // Enlace de acceso directo al pase para quien compró como invitado: el identificador y una firma propia de «ver», distinta de la del QR.
    const accessUrl = context.url(`/${organization.slug}/entrada/${payload.passUuid}?sig=${signPassView(context.qrSecret, payload.passUuid)}`);
    return {
      subject: t('ticket.subjectEvent', { initiative: initiative.title }),
      preheader: t('ticket.preheader'),
      title: t('ticket.titleEvent'),
      paragraphs: [t('ticket.bodyEvent'), t('ticket.summary'), t('supporterShare.accountLine')],
      facts,
      button: { label: t('ticket.cta'), url: accessUrl },
      links: [accountLink(context), paymentHelpLink(context, organization, payload.serialCode)],
      footnote: t('ticket.footnote'),
      footer: 'transactional',
      attachments
    };
  }
};

/** `pledgeFee`: la gestión de Mi Hucha devuelta al cancelar en sus 14 días (Sprint 5.15); la donación sigue en su campaña. */
const refundPayload = z.object({ initiativeId: z.number().int().positive(), amountCents: centsSchema, pledgeFee: z.boolean().optional() });

export const refundIssued: TemplateDefinition<z.infer<typeof refundPayload>> = {
  schema: refundPayload,
  needs: 'initiative',
  invoice: true,
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'refund.issued');
    const organization = organizationOf(context, 'refund.issued');
    return {
      subject: payload.pledgeFee ? t('refund.pledgeFee.subject', { organization: organization.name }) : t('refund.subject', { initiative: initiative.title }),
      preheader: t('refund.preheader'),
      title: t('refund.title'),
      paragraphs: payload.pledgeFee
        ? [t('refund.pledgeFee.body', { amount: context.formatMoney(payload.amountCents), initiative: initiative.title }), t('refund.timing')]
        : [t('refund.body', { amount: context.formatMoney(payload.amountCents) }), t('refund.timing')],
      facts: [{ label: t('refund.amount'), value: context.formatMoney(payload.amountCents) }],
      button: { label: t('refund.cta'), url: context.url(`/${organization.slug}`) },
      footer: 'transactional'
    };
  }
};

const doubleCheckPayload = z.object({
  targetType: z.enum(['IDEA_APPROVAL', 'ESCROW_PAYOUT', 'ACTIVITY_FUND_PAYOUT']),
  /** Título de la idea, de la iniciativa cuyos fondos se liberan o importe del Fondo de actividades, tal como estaba al pedir la firma. */
  targetTitle: z.string().min(1).max(200),
  token: z.string().min(20).max(128),
  otp: z.string().regex(/^\d{6}$/),
  expiresAt: z.iso.datetime(),
  /** Firmas que faltaban al pedir el enlace, contando la de quien lo recibe. Sin él en los mensajes anteriores al Sprint 5.25b. */
  missing: z.number().int().min(1).max(2).optional()
});

/** El título en el asunto: entero casi siempre; uno muy largo, recortado. */
const shortTitle = (title: string): string => (title.length > 60 ? `${title.slice(0, 59)}…` : title);

export const doubleCheckPending: TemplateDefinition<z.infer<typeof doubleCheckPayload>> = {
  schema: doubleCheckPayload,
  // El enlace y el código son de un solo uso: se borran del mensaje en cuanto se envía o se cancela.
  secretFields: ['token', 'otp'],
  needs: 'organization',
  build(payload, context) {
    const { t } = context;
    const organization = organizationOf(context, 'doubleCheck.pending');
    const whatKey = payload.targetType === 'IDEA_APPROVAL' ? 'doubleCheck.ideaApproval' : payload.targetType === 'ACTIVITY_FUND_PAYOUT' ? 'doubleCheck.activityFund' : 'doubleCheck.payout';
    const what = t(whatKey, { title: payload.targetTitle });
    const { missing } = payload;
    return {
      // El asunto dice qué se firma, cuántas firmas faltan y cuánto se tarda (Sprint 5.25b, R-16).
      subject: missing === undefined ? t('doubleCheck.subject', { organization: organization.name }) : t('doubleCheck.subjectMissing', { missing, organization: organization.name, what: t(whatKey, { title: shortTitle(payload.targetTitle) }) }),
      preheader: t('doubleCheck.preheader'),
      title: t('doubleCheck.title'),
      // Una idea también se firma en el panel con el código de la aplicación de verificación (Sprint 5.25f); una liquidación, solo con este enlace.
      paragraphs: [
        ...(missing === undefined ? [] : [t('doubleCheck.missing', { missing })]),
        t('doubleCheck.body', { expires: context.formatDateTime(payload.expiresAt) }),
        ...(payload.targetType === 'IDEA_APPROVAL' ? [t('doubleCheck.panelAlternative')] : [])
      ],
      facts: [{ label: t('doubleCheck.what'), value: what }],
      highlight: { label: t('doubleCheck.codeLabel'), value: payload.otp },
      // El token va en el fragmento (#): el navegador no lo envía al servidor, así que no queda en registros ni en `Referer`.
      button: { label: t('doubleCheck.cta'), url: context.url(`/panel/${organization.slug}/firmar#t=${payload.token}`) },
      footnote: t('doubleCheck.footnote'),
      footer: 'organization'
    };
  }
};
