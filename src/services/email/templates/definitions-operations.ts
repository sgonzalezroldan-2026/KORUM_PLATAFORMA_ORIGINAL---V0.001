import { z } from 'zod';
import { legalPathOf } from '@/core/legal/legal-catalog';
import { inviterDisplayName } from '@/core/panel/team-rules';
import { achievementPath } from '@/lib/seo/portal-routes';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { initiativeOf, organizationOf } from './template-guards';

/**
 * Emails de acceso, de operación de la entidad y de avisos periódicos: enlace y código de acceso, PIN de portería, meta lograda,
 * campaña vencida, ventana de reparto, certificado fiscal, Modelo 182 y aviso de inactividad.
 */

const minutesSchema = z.number().int().positive().max(1_440);

const magicLinkPayload = z.object({ url: z.url({ protocol: /^https?$/ }), minutes: minutesSchema });
export const authMagicLink: TemplateDefinition<z.infer<typeof magicLinkPayload>> = {
  schema: magicLinkPayload,
  secretFields: ['url'],
  build: (payload, { t }): EmailContent => ({
    subject: t('auth.magicLink.subject'),
    preheader: t('auth.magicLink.preheader'),
    title: t('auth.magicLink.title'),
    paragraphs: [t('auth.magicLink.body', { minutes: payload.minutes })],
    facts: [],
    button: { label: t('auth.magicLink.cta'), url: payload.url },
    footnote: t('auth.magicLink.footnote'),
    footer: 'account'
  })
};

const otpPayload = z.object({ code: z.string().regex(/^\d{6,8}$/), minutes: minutesSchema });
export const authOtp: TemplateDefinition<z.infer<typeof otpPayload>> = {
  schema: otpPayload,
  secretFields: ['code'],
  build: (payload, { t }): EmailContent => ({
    subject: t('auth.otp.subject'),
    preheader: t('auth.otp.preheader'),
    title: t('auth.otp.title'),
    paragraphs: [t('auth.otp.body', { minutes: payload.minutes })],
    facts: [],
    highlight: { label: t('auth.otp.codeLabel'), value: payload.code },
    footnote: t('auth.otp.footnote'),
    footer: 'account'
  })
};

const invitationPayload = z.object({
  url: z.url({ protocol: /^https?$/ }),
  hours: z.number().int().positive().max(168),
  organizationName: z.string().min(1).max(120).nullable(),
  roleLabel: z.string().min(1).max(60).nullable(),
  /**
   * Quién propone a esta persona (su nombre, tal como figura en KORUM). Las invitaciones escritas antes del Sprint 5.10c no lo llevan. Un nombre que no sea el de una
   * persona (con un enlace, un dominio o demasiado largo) se descarta aquí también y el email nombra a la entidad: nunca impide enviar la invitación.
   */
  inviterName: z.string().nullable().default(null).transform((value) => inviterDisplayName(value)),
  /** Email de privacidad de KORUM (`platform.company`) al escribir el mensaje; sin él, la frase remite a la política de privacidad. */
  privacyEmail: z.email().max(254).nullable().default(null),
  /**
   * La persona ya tenía una cuenta verificada en KORUM: sus datos no salen solo de esta invitación y no se borran a los 30 días si no la acepta (política de
   * privacidad §3.9 habla de quien no tiene cuenta).
   */
  inviteeKnown: z.boolean().default(false)
});
/**
 * Invitación a activar una cuenta con contraseña: la segunda persona firmante de una entidad, el relevo de un puesto o el Super-Admin (sin entidad). A quien
 * invita una entidad, sus datos los ha dado otra persona: el email le dice de dónde salen, que no hay más, que se borran a los 30 días si no acepta y cómo ejercer
 * sus derechos (primeras capas §4, `L-045`; política de privacidad §3.9).
 */
export const authInvitation: TemplateDefinition<z.infer<typeof invitationPayload>> = {
  schema: invitationPayload,
  secretFields: ['url'],
  build: (payload, { t, url }): EmailContent => {
    const organization = payload.organizationName;
    const role = payload.roleLabel ?? '';
    const policy = url(legalPathOf('privacidad'));
    const dataNotice =
      organization === null
        ? []
        : [
            // Sin el nombre de quien invita (invitaciones escritas antes del Sprint 5.10c), la frase dice solo la entidad.
            t(`auth.invitation.${payload.inviteeKnown ? 'dataSourceKnown' : 'dataSource'}${payload.inviterName === null ? 'Entity' : ''}`, { inviter: payload.inviterName ?? '', organization, role }),
            // A quien ya tenía cuenta no se le habla de borrar nada: solo de cómo ejercer sus derechos.
            payload.inviteeKnown
              ? payload.privacyEmail !== null
                ? t('auth.invitation.dataRightsKnown', { email: payload.privacyEmail, policy })
                : t('auth.invitation.dataRightsKnownPolicy', { policy })
              : payload.privacyEmail !== null
                ? t('auth.invitation.dataRights', { email: payload.privacyEmail, policy })
                : t('auth.invitation.dataRightsPolicy', { policy })
          ];
    return {
      subject: organization !== null ? t('auth.invitation.subject', { organization }) : t('auth.invitation.subjectPlatform'),
      preheader: t('auth.invitation.preheader'),
      title: organization !== null ? t('auth.invitation.title', { organization }) : t('auth.invitation.titlePlatform'),
      paragraphs: [
        organization !== null ? t('auth.invitation.body', { organization, role }) : t('auth.invitation.bodyPlatform'),
        t('auth.invitation.security', { hours: payload.hours }),
        ...dataNotice
      ],
      facts: [],
      button: { label: t('auth.invitation.cta'), url: payload.url },
      footnote: t('auth.invitation.footnote'),
      footer: 'account'
    };
  }
};

const gatePayload = z.object({ initiativeId: z.number().int().positive() });
export const gatePinRevoked: TemplateDefinition<z.infer<typeof gatePayload>> = {
  schema: gatePayload,
  needs: 'initiative',
  build(_payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'gate.pinRevoked');
    const organization = organizationOf(context, 'gate.pinRevoked');
    return {
      subject: t('gate.pinRevoked.subject', { initiative: initiative.title }),
      preheader: t('gate.pinRevoked.preheader'),
      title: t('gate.pinRevoked.title'),
      paragraphs: [t('gate.pinRevoked.body', { initiative: initiative.title })],
      facts: [],
      button: { label: t('gate.pinRevoked.cta'), url: context.url(`/panel/${organization.slug}/taquilla`) },
      footer: 'organization'
    };
  }
};

/**
 * `initiative.goalReached` a quienes firman. Desde el Sprint 5.17b (decisión 68) una campaña con presupuesto sigue recaudando tras llegar a su meta: el primer aviso
 * (`stillOpen`) dice hasta cuándo sigue abierta, que lo nuevo va a la reserva adicional del proyecto y que pueden cerrarla antes para liquidar; el segundo, al
 * cerrarse (por su fecha o porque una persona firmante la cerró, `closedEarly`), que ya pueden liquidar. Un evento agotado manda solo el de siempre.
 */
const goalReachedPayload = z.object({
  initiativeId: z.number().int().positive(),
  stillOpen: z.boolean().optional(),
  closesAt: z.string().datetime().optional(),
  closedEarly: z.boolean().optional(),
  /** La bonificación del Auto-Impulso con que KORUM la completó al cerrar (Sprint 5.21, decisión 239): el aviso es una sorpresa. */
  selfBoostCents: z.number().int().positive().optional(),
  /**
   * Lo recaudado al cerrar (N114): el aviso pinta esa cifra y no la del momento del envío, que un contracargo puede haber bajado entretanto (el cierre siguiente
   * manda otro aviso). Los avisos encolados antes no la llevan y pintan la de la campaña, como entonces.
   */
  raisedCents: z.number().int().nonnegative().optional()
});
/**
 * El enlace a la página «Así lo consiguió» del aviso de una meta conseguida (Sprint 5.25c), mientras el logro se pueda ver. El aviso no invita a recomendar
 * KORUM: sería publicidad en un mensaje del servicio y sin forma de darse de baja (LSSI; decisión 252). La recomendación está en el panel y en esa página.
 */
function storyLinks(context: TemplateContext, organization: NonNullable<TemplateContext['organization']>, initiative: NonNullable<TemplateContext['initiative']>): { links?: Array<{ label: string; url: string }> } {
  const shown = !initiative.suspended && (initiative.status === 'GOAL_REACHED' || initiative.status === 'CLOSED');
  return shown ? { links: [{ label: context.t('goalReached.storyLink'), url: context.url(achievementPath(organization.slug, initiative.id)) }] } : {};
}

export const initiativeGoalReached: TemplateDefinition<z.infer<typeof goalReachedPayload>> = {
  schema: goalReachedPayload,
  needs: 'initiative',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'initiative.goalReached');
    const organization = organizationOf(context, 'initiative.goalReached');
    const body = t('goalReached.body', { initiative: initiative.title, goal: context.formatMoney(initiative.goalCents), count: initiative.totalContributions });
    if (payload.stillOpen) {
      return {
        subject: t('goalReached.openSubject', { initiative: initiative.title }),
        preheader: t('goalReached.openPreheader'),
        title: t('goalReached.title'),
        paragraphs: [body, t('goalReached.openNext', { date: context.formatDateTime(payload.closesAt ?? initiative.closesAt) }), t('goalReached.openClose')],
        facts: [],
        button: { label: t('goalReached.cta'), url: context.url(`/panel/${organization.slug}`) },
        footer: 'organization'
      };
    }
    if (payload.selfBoostCents !== undefined) {
      return {
        subject: t('goalReached.selfBoostSubject', { initiative: initiative.title }),
        preheader: t('goalReached.preheader'),
        title: t('goalReached.title'),
        paragraphs: [
          t('goalReached.closedWithSelfBoost', { initiative: initiative.title }),
          t('goalReached.selfBoostRaised', { raised: context.formatMoney(payload.raisedCents ?? initiative.raisedCents), goal: context.formatMoney(initiative.goalCents), boost: context.formatMoney(payload.selfBoostCents) }),
          t('goalReached.selfBoostInvoice'),
          t('goalReached.next')
        ],
        ...storyLinks(context, organization, initiative),
        facts: [],
        button: { label: t('goalReached.payoutCta'), url: context.url(`/panel/${organization.slug}/liquidaciones`) },
        footer: 'organization'
      };
    }
    const closed = payload.closedEarly === true ? t('goalReached.closedEarly', { initiative: initiative.title }) : payload.closedEarly === false ? t('goalReached.closedAtDate', { initiative: initiative.title }) : null;
    return {
      subject: t(closed ? 'goalReached.closedSubject' : 'goalReached.subject', { initiative: initiative.title }),
      preheader: t('goalReached.preheader'),
      title: t('goalReached.title'),
      paragraphs: [...(closed ? [closed, t('goalReached.closedRaised', { raised: context.formatMoney(payload.raisedCents ?? initiative.raisedCents), goal: context.formatMoney(initiative.goalCents) })] : [body]), t('goalReached.next')],
      ...storyLinks(context, organization, initiative),
      facts: [],
      button: { label: t(closed ? 'goalReached.payoutCta' : 'goalReached.cta'), url: context.url(`/panel/${organization.slug}${closed ? '/liquidaciones' : ''}`) },
      footer: 'organization'
    };
  }
};

/**
 * `initiative.expired`: la campaña ha vencido sin llegar a la meta (Sprint 5.17, decisión 29; textos de la SESIÓN R1, `R-27`: sin sonar a fracaso y con lo que se
 * puede hacer). Dice hasta cuándo puede decidir la entidad y qué día devuelve la plataforma si calla; o, si ya no se puede votar, que la devolución ha empezado
 * (decisión 125). Los avisos de antes del 5.17 no llevan la fecha: se envían con el texto de entonces.
 */
const expiredPayload = z.object({
  initiativeId: z.number().int().positive(),
  walletEscrowId: z.string().nullish(),
  raisedCents: z.number().int().nonnegative(),
  goalCents: z.number().int().positive(),
  refundAt: z.string().datetime().optional(),
  refundingNow: z.boolean().optional()
});
export const initiativeExpired: TemplateDefinition<z.infer<typeof expiredPayload>> = {
  schema: expiredPayload,
  needs: 'initiative',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'initiative.expired');
    const organization = organizationOf(context, 'initiative.expired');
    const amounts = { initiative: initiative.title, raised: context.formatMoney(payload.raisedCents), goal: context.formatMoney(payload.goalCents) };
    const panel = context.url(`/panel/${organization.slug}/vencidas`);
    if (payload.refundingNow === true) {
      return {
        subject: t('expired.refundingSubject', { initiative: initiative.title }),
        preheader: t('expired.refundingPreheader'),
        title: t('expired.refundingTitle'),
        paragraphs: [t(payload.raisedCents > 0 ? 'expired.refundingBody' : 'expired.emptyBody', amounts), t('expired.thanks')],
        facts: [],
        button: { label: t('expired.followCta'), url: panel },
        footer: 'organization'
      };
    }
    const refundAt = payload.refundAt ? new Date(payload.refundAt) : null;
    return {
      subject: t('expired.subject', amounts),
      preheader: t('expired.preheader'),
      title: t('expired.title'),
      paragraphs: [
        t('expired.body', amounts),
        ...(refundAt ? [t('expired.deadline', { lastDay: context.formatDate(new Date(refundAt.getTime() - 1)), refundDay: context.formatDate(refundAt) })] : [])
      ],
      facts: refundAt ? [{ label: t('expired.lastDayLabel'), value: context.formatDate(new Date(refundAt.getTime() - 1)) }] : [],
      button: { label: t('expired.cta'), url: panel },
      footer: 'organization'
    };
  }
};

const splitPayload = z.object({ initiativeId: z.number().int().positive(), walletEscrowId: z.string().nullish(), daysLeft: z.number().int() });
export const splitWindowExpiring: TemplateDefinition<z.infer<typeof splitPayload>> = {
  schema: splitPayload,
  needs: 'initiative',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'split.windowExpiring');
    const organization = organizationOf(context, 'split.windowExpiring');
    const days = Math.max(payload.daysLeft, 0);
    return {
      subject: t('split.expiring.subject', { days, initiative: initiative.title }),
      preheader: t('split.expiring.preheader'),
      title: t('split.expiring.title'),
      paragraphs: [t('split.expiring.body', { days, initiative: initiative.title })],
      facts: [],
      button: { label: t('split.expiring.cta'), url: context.url(`/panel/${organization.slug}`) },
      footer: 'organization'
    };
  }
};

export const splitWindowExpired: TemplateDefinition<z.infer<typeof splitPayload>> = {
  schema: splitPayload,
  needs: 'initiative',
  build(_payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'split.windowExpired');
    const organization = organizationOf(context, 'split.windowExpired');
    return {
      subject: t('split.expired.subject', { initiative: initiative.title }),
      preheader: t('split.expired.preheader'),
      title: t('split.expired.title'),
      paragraphs: [t('split.expired.body', { initiative: initiative.title })],
      facts: [],
      button: { label: t('split.expired.cta'), url: context.url(`/panel/${organization.slug}`) },
      footer: 'organization'
    };
  }
};

const yearPayload = z.object({ fiscalYear: z.number().int().min(2020).max(2100) });
export const taxCertificateReady: TemplateDefinition<z.infer<typeof yearPayload>> = {
  schema: yearPayload,
  build: (payload, context): EmailContent => ({
    subject: context.t('tax.certificateReady.subject', { year: payload.fiscalYear }),
    preheader: context.t('tax.certificateReady.preheader'),
    title: context.t('tax.certificateReady.title'),
    paragraphs: [context.t('tax.certificateReady.body', { year: payload.fiscalYear })],
    facts: [],
    button: { label: context.t('tax.certificateReady.cta'), url: context.url('/mi-cuenta/certificados') },
    footer: 'account'
  })
};

export const model182Reminder: TemplateDefinition<z.infer<typeof yearPayload>> = {
  schema: yearPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'model182.reminder');
    return {
      subject: t('model182.subject', { year: payload.fiscalYear }),
      preheader: t('model182.preheader'),
      title: t('model182.title'),
      paragraphs: [t('model182.body', { year: payload.fiscalYear })],
      facts: [],
      button: { label: t('model182.cta'), url: context.url(`/panel/${organization.slug}/fiscal`) },
      footer: 'organization'
    };
  }
};

const inactivityPayload = z.object({ eraseOn: z.iso.datetime() });
export const privacyInactivityNotice: TemplateDefinition<z.infer<typeof inactivityPayload>> = {
  schema: inactivityPayload,
  build(payload, context): EmailContent {
    const { t } = context;
    const date = context.formatDate(payload.eraseOn);
    return {
      subject: t('inactivity.subject', { date }),
      preheader: t('inactivity.preheader'),
      title: t('inactivity.title'),
      paragraphs: [t('inactivity.body', { date }), t('inactivity.kept'), t('inactivity.keep')],
      facts: [],
      button: { label: t('inactivity.cta'), url: context.url('/login') },
      footer: 'account'
    };
  }
};
