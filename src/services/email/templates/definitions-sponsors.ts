import { z } from 'zod';
import { sponsorDocumentPath, sponsorDuplicateRefundPath, sponsorOptOutPath, sponsorRenewalPath, type SponsorDocumentKind } from '@/lib/seo/portal-routes';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { organizationOf } from './template-guards';

/**
 * Emails al comercio tras la decisión de la entidad (Sprint 4.2b). `sponsor.welcome`: aprobado, con un solo botón a sus documentos (el justificante,
 * desde el que se abren la factura y el cartel del escaparate; el cartel lleva su propia firma, porque es lo que se comparte). `sponsor.rejected`: no admitido, con el motivo que
 * escribió la entidad, la devolución del 100 % y, si había factura, su rectificativa. El enlace firmado es secreto: se borra del mensaje al enviarlo.
 */

const order = z.string().regex(/^KS[0-9A-F]{16}$/);
const sig = z.string().regex(/^[0-9a-f]{64}$/);

const documentUrl = (context: TemplateContext, slug: string, kind: SponsorDocumentKind, payload: { order: string; sig: string }) =>
  context.url(`${sponsorDocumentPath(slug, kind)}?${new URLSearchParams({ pedido: payload.order, sig: payload.sig }).toString()}`);

const termsVersion = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/).optional();
// Desde el Sprint 5.16b, con la versión de las condiciones que aceptó al pagar y el resumen de lo que aplica; una sola acción (revisión R-42).
// `tacit` (Sprint 5.16c): admitido porque la entidad no decidió en 14 días (decisión 78).
const welcomePayload = z.object({ sponsorId: z.number().int().positive(), level: z.enum(['ORO', 'PLATA', 'BRONCE']), matching: z.boolean(), expiresAt: z.iso.datetime(), order, sig, termsVersion, tacit: z.boolean().optional(), fund: z.boolean().optional(), forProfit: z.boolean().optional() });
export const sponsorWelcome: TemplateDefinition<z.infer<typeof welcomePayload>> = {
  schema: welcomePayload,
  secretFields: ['sig'],
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.welcome');
    const date = context.formatDate(payload.expiresAt);
    const level = t(`sponsor.level.${payload.level}`);
    return {
      subject: t('sponsor.welcome.subject', { organization: organization.name }),
      preheader: t('sponsor.welcome.preheader'),
      title: t('sponsor.welcome.title'),
      paragraphs: [
        t(payload.tacit ? 'sponsor.welcome.bodyTacit' : 'sponsor.welcome.body', { organization: organization.name, level, date }),
        ...(payload.matching ? [t('sponsor.welcome.matching')] : []),
        // Colegio con ánimo de lucro (Sprint 5.22b, decisión 244): su patrocinio entra en el Fondo de actividades, no en una campaña.
        t(payload.fund ? 'sponsor.welcome.summaryFund' : payload.forProfit ? 'sponsor.welcome.summaryForProfit' : 'sponsor.welcome.summary', { organization: organization.name }),
        t('sponsor.welcome.documents', { organization: organization.name }),
        t('sponsor.welcome.poster', { organization: organization.name, date })
      ],
      facts: [
        { label: t('sponsor.welcome.levelLabel'), value: level },
        { label: t('sponsor.welcome.until'), value: date },
        ...(payload.termsVersion ? [{ label: t('sponsor.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) }] : [])
      ],
      // Al justificante, con la firma del pedido: desde ahí se abren la factura y el cartel (este con su propia firma, que es la que se comparte).
      button: { label: t('sponsor.welcome.cta'), url: documentUrl(context, organization.slug, 'justificante', payload) },
      footer: 'transactional'
    };
  }
};

const rejectedPayload = z.object({ sponsorId: z.number().int().positive(), reason: z.string().min(1).max(400), refundCents: z.number().int().positive(), rectified: z.boolean(), order, sig, expiresAt: z.iso.datetime().optional() });
export const sponsorRejected: TemplateDefinition<z.infer<typeof rejectedPayload>> = {
  schema: rejectedPayload,
  secretFields: ['sig'],
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.rejected');
    const amount = context.formatMoney(payload.refundCents);
    return {
      subject: t('sponsor.rejected.subject', { organization: organization.name }),
      preheader: t('sponsor.rejected.preheader'),
      title: t('sponsor.rejected.title'),
      paragraphs: [
        t('sponsor.rejected.body', { organization: organization.name, amount }),
        t('sponsor.rejected.reason', { reason: payload.reason }),
        // El motivo lo escribe la entidad y llega tal cual: KORUM no lo redacta ni lo revisa (`L-037`, condiciones para comercios §5.2).
        t('sponsor.rejected.reasonAuthor', { organization: organization.name }),
        ...(payload.rectified ? [t('sponsor.rejected.rectified')] : [])
      ],
      facts: [{ label: t('sponsor.rejected.amount'), value: amount }],
      button: payload.rectified
        ? { label: t('sponsor.rejected.ctaRectified'), url: documentUrl(context, organization.slug, 'rectificativa', payload) }
        : { label: t('sponsor.rejected.cta'), url: documentUrl(context, organization.slug, 'justificante', payload) },
      footnote: t('sponsor.rejected.footnote'),
      footer: 'transactional'
    };
  }
};

/*
 * Renovación y reasignación (Sprint 4.2d). El enlace de la renovación (`token`) es secreto: abre la página de pago de la renovación de ese comercio.
 * `expiresAt` es hasta cuándo vale (la bandeja no envía uno caducado) y `badgeExpiresAt`, cuándo vence el distintivo.
 */

const renewalToken = z.string().regex(/^[1-9]\d{0,9}\.\d{10,13}\.[0-9a-f]{64}$/);
const linkToken = z.string().regex(/^[1-9]\d{0,9}\.[0-9a-f]{64}$/);
// `optOutToken` (Sprint 5.16c): la baja de estos emails (LSSI art. 21.2, decisión 122). Los mensajes anteriores no la llevan.
const renewalLinkPayload = z.object({
  sponsorId: z.number().int().positive(),
  amountCents: z.number().int().positive(),
  badgeExpiresAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  token: renewalToken,
  optOutToken: linkToken.optional()
});
type RenewalLinkPayload = z.infer<typeof renewalLinkPayload>;

const renewalUrl = (context: TemplateContext, slug: string, token: string) => context.url(`${sponsorRenewalPath(slug)}?${new URLSearchParams({ r: token }).toString()}`);

function renewalEmail(key: 'renewalNotice' | 'renewalLink' | 'renewalInvite'): TemplateDefinition<RenewalLinkPayload> {
  return {
    schema: renewalLinkPayload,
    secretFields: ['token', 'optOutToken'],
    needs: 'organization',
    build(payload, context): EmailContent {
      const { t } = context;
      const organization = organizationOf(context, `sponsor.${key}`);
      const date = context.formatDate(payload.badgeExpiresAt);
      const until = context.formatDate(payload.expiresAt);
      const amount = context.formatMoney(payload.amountCents);
      // La invitación dice «caduca» o «caducó» según si el distintivo ya había caducado al escribir el mensaje.
      const verb = key === 'renewalInvite' ? t(new Date(payload.badgeExpiresAt).getTime() <= context.createdAt.getTime() ? 'sponsor.renewalInvite.verbPast' : 'sponsor.renewalInvite.verbFuture') : '';
      return {
        subject: t(`sponsor.${key}.subject`, { organization: organization.name, date }),
        preheader: t(`sponsor.${key}.preheader`),
        title: t(`sponsor.${key}.title`),
        // El día que vence, el enlace dice también lo del cartel (`L-038`): ese día no recibe el aviso aparte.
        paragraphs: [t(`sponsor.${key}.body`, { organization: organization.name, date, amount, until, verb }), ...(key === 'renewalLink' ? [t('sponsor.renewalLink.poster', { organization: organization.name })] : [])],
        facts: [
          { label: t(`sponsor.${key}.amount`), value: amount },
          { label: t(`sponsor.${key}.date`), value: key === 'renewalNotice' ? date : until }
        ],
        // Sin cobro automático: el enlace lleva a la renovación, que se paga en la página de Paycomet.
        button: { label: t(`sponsor.${key}.cta`), url: renewalUrl(context, organization.slug, payload.token) },
        footnote: t('sponsor.renewal.footnote'),
        ...(payload.optOutToken
          ? { unsubscribe: { label: t('sponsor.renewal.unsubscribe', { organization: organization.name }), url: context.url(`${sponsorOptOutPath(organization.slug)}?${new URLSearchParams({ b: payload.optOutToken }).toString()}`) } }
          : {}),
        footer: 'transactional'
      };
    }
  };
}

export const sponsorRenewalNotice = renewalEmail('renewalNotice');
export const sponsorRenewalLink = renewalEmail('renewalLink');
/** Invitación a renovar a un comercio que no marcó «renovar cada año» (Sprint 4.2f): la envía la entidad, una vez por año de distintivo. */
export const sponsorRenewalInvite = renewalEmail('renewalInvite');

const titles = z.array(z.string().min(1).max(200)).min(1).max(5);
/** «A, B y 2 más»: los títulos de las campañas que han recibido el dinero (como mucho 5 en el mensaje). */
const campaignList = (context: TemplateContext, names: readonly string[], more: number) =>
  more > 0 ? context.t('sponsor.reassigned.listMore', { list: names.join(', '), more }) : names.join(', ');

const renewedPayload = z.object({
  sponsorId: z.number().int().positive(),
  level: z.enum(['ORO', 'PLATA', 'BRONCE']),
  amountCents: z.number().int().positive(),
  expiresAt: z.iso.datetime(),
  placed: titles.optional(),
  more: z.number().int().min(0).max(1_000).optional(),
  poolDeadline: z.iso.datetime().optional(),
  manual: z.boolean().optional(),
  /** Colegio con ánimo de lucro (Sprint 5.22b): la renovación entra en su Fondo de actividades. */
  fund: z.boolean().optional(),
  chained: z.boolean().optional(),
  // Renovación pagada dos veces (Sprint 5.16c, decisión 25): hasta cuándo puede recuperarla y el enlace (secreto) para hacerlo.
  refundUntil: z.iso.datetime().optional(),
  refundToken: linkToken.optional(),
  /** Con el botón de recuperar el pago, `expiresAt` es el de sus secretos y la fecha del distintivo va aquí. */
  badgeExpiresAt: z.iso.datetime().optional(),
  order: z
    .string()
    .regex(/^KR[0-9A-F]{16}$/)
    .optional(),
  sig: sig.optional()
});
export const sponsorRenewed: TemplateDefinition<z.infer<typeof renewedPayload>> = {
  schema: renewedPayload,
  secretFields: ['sig', 'refundToken'],
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.renewed');
    const date = context.formatDate(payload.badgeExpiresAt ?? payload.expiresAt);
    const amount = context.formatMoney(payload.amountCents);
    const level = t(`sponsor.level.${payload.level}`);
    const destination = payload.placed
      ? t('sponsor.renewed.placed', { amount, list: campaignList(context, payload.placed, payload.more ?? 0) })
      : payload.fund
        ? t('sponsor.renewed.fund', { amount, organization: organization.name })
        : payload.poolDeadline
        ? t(payload.manual ? 'sponsor.creditPool.bodyManual' : 'sponsor.creditPool.bodyWaiting', { amount, deadline: context.formatDate(payload.poolDeadline), organization: organization.name })
        : null;
    return {
      subject: t('sponsor.renewed.subject', { organization: organization.name }),
      preheader: t('sponsor.renewed.preheader'),
      title: t('sponsor.renewed.title'),
      paragraphs: [
        t('sponsor.renewed.body', { organization: organization.name, level, date }),
        ...(payload.chained ? [t(payload.refundUntil ? 'sponsor.renewed.chainedRefund' : 'sponsor.renewed.chained', { date, until: payload.refundUntil ? context.formatDate(payload.refundUntil) : '' })] : []),
        ...(destination ? [destination] : [])
      ],
      facts: [
        { label: t('sponsor.welcome.levelLabel'), value: level },
        { label: t('sponsor.welcome.until'), value: date }
      ],
      // Pagada dos veces: el botón es el de recuperarla (decisión 25). Si no, al justificante y la factura de la renovación, con la firma de su pedido; sin ella (no debería
      // faltar), al directorio.
      button: payload.refundToken
        ? { label: t('sponsor.renewed.ctaRefund'), url: context.url(`${sponsorDuplicateRefundPath(organization.slug)}?${new URLSearchParams({ d: payload.refundToken }).toString()}`) }
        : payload.order && payload.sig
          ? { label: t('sponsor.welcome.cta'), url: documentUrl(context, organization.slug, 'justificante', { order: payload.order, sig: payload.sig }) }
          : { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};

// `donation`: el comercio donó (Sprint 5.16b): sin patrocinio, distintivo ni publicidad en los textos (auditoría financiera del 5.16b, H5).
const reassignedPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: z.number().int().positive(), titles, more: z.number().int().min(0).max(1_000), donation: z.boolean().default(false) });
export const sponsorReassigned: TemplateDefinition<z.infer<typeof reassignedPayload>> = {
  schema: reassignedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.reassigned');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t(payload.donation ? 'sponsor.reassigned.subjectDonation' : 'sponsor.reassigned.subject', { organization: organization.name }),
      preheader: t('sponsor.reassigned.preheader'),
      title: t('sponsor.reassigned.title'),
      paragraphs: [t('sponsor.reassigned.body', { organization: organization.name, amount, list: campaignList(context, payload.titles, payload.more) }), t(payload.donation ? 'sponsor.reassigned.whyDonation' : 'sponsor.reassigned.why')],
      facts: [{ label: t('sponsor.renewalNotice.amount'), value: amount }],
      button: { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};

const creditPoolPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: z.number().int().positive(), deadline: z.iso.datetime(), manual: z.boolean(), donation: z.boolean().default(false) });
export const sponsorCreditPool: TemplateDefinition<z.infer<typeof creditPoolPayload>> = {
  schema: creditPoolPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.creditPool');
    const amount = context.formatMoney(payload.amountCents);
    const deadline = context.formatDate(payload.deadline);
    return {
      subject: t(payload.donation ? 'sponsor.creditPool.subjectDonation' : 'sponsor.creditPool.subject', { organization: organization.name }),
      preheader: t('sponsor.creditPool.preheader'),
      title: t('sponsor.creditPool.title'),
      paragraphs: [t(payload.manual ? 'sponsor.creditPool.bodyManual' : 'sponsor.creditPool.bodyWaiting', { organization: organization.name, amount, deadline }), ...(payload.donation ? [] : [t('sponsor.creditPool.visible')])],
      facts: [
        { label: t('sponsor.renewalNotice.amount'), value: amount },
        { label: t('sponsor.creditPool.deadline'), value: deadline }
      ],
      button: { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};
