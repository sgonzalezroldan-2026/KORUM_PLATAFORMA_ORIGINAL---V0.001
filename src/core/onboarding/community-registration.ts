import { randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { academicYearFor } from '@/core/finance/academic-year';
import { newWalletId } from '@/core/finance/wallet-id';
import { InvalidEmailError, isDisposableEmail, normalizeCanonicalEmail } from '@/core/security/email-normalizer';
import type { Locale } from '@/generated/prisma/enums';
import { inTransaction, type Db } from '@/lib/db';
import { queueAuthEmail, type DispatchEmails } from '@/lib/auth/auth-emails';
import { lockEntityLegalTexts, recordLegalAcceptances, resolveLegalVersion } from '@/services/legal/legal-archive.service';
import { inviterDisplayName } from '@/core/panel/team-rules';
import { privacyContactEmail } from '@/services/legal/legal-page-data';
import { isKnownAccount } from '@/services/panel/team-common';
import { createInvitation, INVITATION_HOURS, invitationUrl, listPendingCosignerInvitations } from './invitations';
import { provinceByPostalCode } from './provinces';
import { normalizeReferralCode } from '@/core/entity/referral-rules';
import { findReferrer, recordReferral } from '@/services/entity/referral.service';
import { declineEntityReminders } from '@/services/account/entity-reminder-preference.service';
import { ownershipFor, participationTemplate, registrationIssues, registrationSchema, type RegistrationInput, type RegistrationIssue } from './registration-rules';
import { grantExemptionLot } from '@/core/finance/exemption-lots';
import { courseExemptionStart } from '@/core/finance/exemption-rules';
import { notifyGrantedLots } from '@/core/finance/quota-renewal';

/**
 * Alta autónoma de una entidad (`/registro-comunidad`, QA-M02). En una sola transacción:
 *
 * 1. La entidad, con sus tarifas copiadas del motor de reglas (`GlobalConfig`): **1.000 € exentos** (o lo que fije el Super-Admin), el curso
 *    de sus cupos desde el primer día (`quotaPeriod = academicYearFor(now)`), su hucha `WLT-ESC-XXXXXX`, la plantilla de grupos de su vertical,
 *    el idioma de sus contenidos y si aparece en buscadores. KYB `PENDING`: sin documentos no podrá publicar campañas con cobro.
 * 2. La persona `DIRECTOR` (cuenta nueva con contraseña, pendiente de verificar el email con un código) y, con doble firma, la invitación a la `COSIGNER`,
 *    que solo pasa a firmar cuando la acepta. Con firma única (decisión 95) la entidad nace en `SINGLE`, sin segunda persona, y la confirmación de que
 *    asume esa responsabilidad queda en la auditoría del alta.
 * 3. Si alguien os recomendó (código opcional, Sprint 5.25c), queda anotado quién.
 * 4. El email de invitación al cofirmante, en la bandeja de salida (solo con doble firma).
 * 5. La aceptación de las condiciones para entidades y del contrato de encargo (Sprint 5.10a, `QA-LEG02`): solo las versiones vigentes y publicadas, las
 *    que la persona tenía delante; si mientras tanto se publicó otra, el alta se para y se le enseña la nueva.
 *
 * Una cuenta que ya existe nunca recibe una contraseña elegida por otra persona: si el email de quien dirige ya tiene cuenta, el alta exige
 * haber iniciado sesión con ella.
 */

export type RegistrationFailure =
  | { code: 'INVALID'; issues: RegistrationIssue[]; fields: string[] }
  | { code: 'SLUG_TAKEN' }
  | { code: 'SAME_INBOX' }
  | { code: 'DISPOSABLE_EMAIL'; field: 'director.email' | 'cosigner.email' }
  | { code: 'DIRECTOR_EMAIL_IN_USE' }
  | { code: 'COSIGNER_UNAVAILABLE' }
  /** El código de quien os recomendó no es de ninguna entidad: se corrige o se borra. */
  | { code: 'REFERRAL_UNKNOWN' }
  /** Se publicó otra versión de las condiciones o del contrato mientras se rellenaba el formulario: van las vigentes para enseñarlas. */
  | { code: 'LEGAL_CHANGED'; legal: RegistrationLegalVersions }
  /** Aún no hay condiciones para entidades o contrato de encargo publicados: sin ellos no se puede dar de alta ninguna entidad. */
  | { code: 'LEGAL_UNAVAILABLE' };

export interface RegistrationLegalText {
  version: string;
  locale: Locale;
  contentSha256: string;
}

/** Los dos textos que se aceptan en el alta, tal como los ve la persona: versión, idioma (el castellano si aún no están traducidos) y huella. */
export interface RegistrationLegalVersions {
  entityTerms: RegistrationLegalText;
  processingContract: RegistrationLegalText;
}

/** Las versiones vigentes de los dos textos que se aceptan en el alta, en el idioma de la página (o en castellano, si aún no están traducidos). */
export async function currentRegistrationLegal(db: Db, locale: Locale) {
  const [terms, contract] = await Promise.all([resolveLegalVersion(db, 'condiciones-entidades', locale), resolveLegalVersion(db, 'contrato-de-encargo', locale)]);
  if (!terms || !contract) return null;
  return {
    versions: {
      entityTerms: { version: terms.version, locale: terms.locale, contentSha256: terms.contentSha256 },
      processingContract: { version: contract.version, locale: contract.locale, contentSha256: contract.contentSha256 }
    } satisfies RegistrationLegalVersions,
    items: [
      { document: 'condiciones-entidades' as const, locale: terms.locale, version: terms.version },
      { document: 'contrato-de-encargo' as const, locale: contract.locale, version: contract.version }
    ]
  };
}

export class RegistrationError extends Error {
  constructor(readonly failure: RegistrationFailure) {
    super(`No se puede dar de alta la entidad: ${failure.code}.`);
    this.name = 'RegistrationError';
  }
}

export interface RegistrationContext {
  /** Cuenta con la que se ha iniciado sesión al enviar el formulario (de la sesión, nunca del formulario). */
  sessionUserId: string | null;
  /** Idioma de la página: el de las cuentas nuevas y sus emails. */
  locale: Locale;
  appUrl: string;
  hmacSecret: string;
  dispatch: DispatchEmails;
  now?: Date;
}

export interface RegistrationResult {
  organizationId: string;
  slug: string;
  directorUserId: string;
  /** La cuenta de quien dirige es nueva: hay que verificar su email con el código antes de entrar. */
  directorNeedsVerification: boolean;
  /** Lo que se aceptó y cuándo: la pantalla final lo confirma (LSSI, art. 28). */
  legal: RegistrationLegalVersions;
  acceptedAt: Date;
}

function canonical(email: string, field: 'director.email' | 'cosigner.email'): string {
  try {
    const value = normalizeCanonicalEmail(email);
    if (isDisposableEmail(value)) throw new RegistrationError({ code: 'DISPOSABLE_EMAIL', field });
    return value;
  } catch (error) {
    if (error instanceof InvalidEmailError) throw new RegistrationError({ code: 'INVALID', issues: [], fields: [field] });
    throw error;
  }
}

/** Valida forma y reglas. Devuelve la entrada limpia o lanza `RegistrationError` con todos los campos a corregir. */
export function validateRegistration(raw: unknown): RegistrationInput {
  const parsed = registrationSchema.safeParse(raw);
  if (!parsed.success) throw new RegistrationError({ code: 'INVALID', issues: [], fields: [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))] });
  const issues = registrationIssues(parsed.data);
  if (issues.length > 0) throw new RegistrationError({ code: 'INVALID', issues, fields: [] });
  return parsed.data;
}

export async function registerCommunity(db: Db, raw: unknown, context: RegistrationContext): Promise<RegistrationResult> {
  const input = validateRegistration(raw);
  const now = context.now ?? new Date();
  const directorCanonical = canonical(input.director.email, 'director.email');
  // Con firma única lo escrito en el bloque de la segunda persona se descarta: no se crea su cuenta ni se le escribe.
  const cosigner = input.signatureMode === 'DOUBLE' ? input.cosigner! : null;
  const cosignerCanonical = cosigner ? canonical(cosigner.email, 'cosigner.email') : null;
  if (directorCanonical === cosignerCanonical) throw new RegistrationError({ code: 'SAME_INBOX' });

  const queued: number[] = [];
  const result = await inTransaction(db, async (tx) => {
    // El bloqueo compartido ordena el alta con la publicación de una versión nueva de estos textos (auditoría de seguridad del 5.10a): o se publica antes y el alta
    // la ve, o se publica después y esta entidad recibe su aviso de 30 días.
    await lockEntityLegalTexts(tx, 'shared');
    const legal = await currentRegistrationLegal(tx, context.locale);
    if (!legal) throw new RegistrationError({ code: 'LEGAL_UNAVAILABLE' });
    if (legal.versions.entityTerms.contentSha256 !== input.acceptedLegal.entityTerms || legal.versions.processingContract.contentSha256 !== input.acceptedLegal.processingContract) throw new RegistrationError({ code: 'LEGAL_CHANGED', legal: legal.versions });
    if (await tx.organization.findUnique({ where: { slug: input.slug }, select: { id: true } })) throw new RegistrationError({ code: 'SLUG_TAKEN' });
    // Un código mal escrito para el alta antes de crear nada: ignorarlo en silencio perdería la recomendación sin que nadie lo supiera.
    let referrerId: string | null = null;
    if (input.referralCode !== '') {
      const code = normalizeReferralCode(input.referralCode);
      const referrer = code ? await findReferrer(tx, code) : null;
      if (!referrer) throw new RegistrationError({ code: 'REFERRAL_UNKNOWN' });
      referrerId = referrer.id;
    }
    const [existingDirector, existingCosigner] = await Promise.all([
      tx.user.findUnique({ where: { canonicalEmail: directorCanonical }, select: { id: true, isSuperadmin: true, gdprAnonymizedAt: true, accounts: { where: { providerId: 'credential', password: { not: null } }, select: { id: true } } } }),
      cosignerCanonical ? tx.user.findUnique({ where: { canonicalEmail: cosignerCanonical }, select: { id: true, email: true, isSuperadmin: true, gdprAnonymizedAt: true } }) : null
    ]);
    // Las cuentas que ya existen se bloquean y se vuelve a leer su rol: si a la vez aceptan una invitación de Super-Admin (que bloquea la misma fila), una de las dos operaciones espera a la
    // otra y nadie acaba siendo Super-Admin y firmante a la vez.
    for (const id of [existingDirector?.id, existingCosigner?.id].filter((value): value is string => value !== undefined).sort()) await tx.user.updateMany({ where: { id }, data: { updatedAt: now } });
    const lockedIds = [existingDirector?.id, existingCosigner?.id].filter((value): value is string => value !== undefined);
    const nowAdmins = new Set((await tx.user.findMany({ where: { id: { in: lockedIds }, isSuperadmin: true }, select: { id: true } })).map((row) => row.id));
    if (existingDirector && nowAdmins.has(existingDirector.id)) existingDirector.isSuperadmin = true;
    if (existingCosigner && nowAdmins.has(existingCosigner.id)) existingCosigner.isSuperadmin = true;
    // Sin sesión de esa misma cuenta (y verificada hace poco: la decide quien llama) no se toca una cuenta existente. El Super-Admin no firma.
    if (existingDirector && (existingDirector.id !== context.sessionUserId || existingDirector.gdprAnonymizedAt || existingDirector.isSuperadmin)) throw new RegistrationError({ code: 'DIRECTOR_EMAIL_IN_USE' });
    // El Super-Admin nunca firma por una entidad, y una cuenta suprimida no puede recibir cargos.
    if (existingCosigner && (existingCosigner.isSuperadmin || existingCosigner.gdprAnonymizedAt)) throw new RegistrationError({ code: 'COSIGNER_UNAVAILABLE' });

    // Se bloquea la fila global antes de leerla: si el Super-Admin está guardando reglas, el alta espera y copia las nuevas; si ya había empezado el alta, el guardado espera y las propaga a esta entidad.
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const rules = await tx.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
    const organizationId = randomUUID();
    await tx.organization.create({
      data: {
        id: organizationId,
        slug: input.slug,
        name: input.name,
        legalName: input.legalName,
        legalForm: input.legalForm,
        centerOwnership: ownershipFor(input),
        vertical: input.vertical,
        province: provinceByPostalCode(input.postalCode)!.name,
        provinceCode: provinceByPostalCode(input.postalCode)!.code,
        city: input.city,
        postalCode: input.postalCode,
        fiscalAddress: input.fiscalAddress === '' ? null : input.fiscalAddress,
        contactEmail: input.director.email,
        contactPhone: input.director.phone,
        walletId: newWalletId(),
        ley49: input.ley49,
        exemptLimitCents: rules.exemptLimitCents,
        exemptRemainingCents: rules.exemptLimitCents,
        t1Bps: rules.t1Bps,
        t2Bps: rules.t2Bps,
        t3Bps: rules.t3Bps,
        sponsorFeeBps: rules.sponsorFeeBps,
        sponsorDonationFeeBps: rules.sponsorDonationFeeBps,
        fullIntegrityCheckCents: rules.fullIntegrityCheckCents,
        ticketFeeFixedCents: rules.ticketFeeFixedCents,
        ticketFeeBps: rules.ticketFeeBps,
        voucherFeeFixedCents: rules.voucherFeeFixedCents,
        voucherFeeBps: rules.voucherFeeBps,
        maintActive: rules.maintActive,
        maintPerInitCents: rules.maintPerInitCents,
        maintAnnualCapCents: rules.maintAnnualCapCents,
        exemptCapPerCampaignCents: rules.exemptCapPerCampaignCents,
        exemptCapPerCampaignBps: rules.exemptCapPerCampaignBps,
        quotaPeriod: academicYearFor(now),
        participationGroupsJson: participationTemplate(input.vertical).map((cluster) => ({ group: cluster.group, items: cluster.items })),
        contentLocale: input.contentLocale,
        publicIndexing: input.publicIndexing,
        signatureMode: input.signatureMode
      }
    });

    const directorUserId = existingDirector?.id ?? randomUUID();
    if (!existingDirector) {
      await tx.user.create({ data: { id: directorUserId, name: input.director.name, email: input.director.email, canonicalEmail: directorCanonical, locale: context.locale } });
    }
    if (!existingDirector || existingDirector.accounts.length === 0) {
      await tx.account.create({ data: { id: randomUUID(), userId: directorUserId, accountId: directorUserId, providerId: 'credential', password: await hashPassword(input.director.password) } });
    }
    await tx.organizationMember.create({ data: { organizationId, userId: directorUserId, role: 'DIRECTOR', roleLabel: input.director.roleLabel } });
    if (input.noReminders) await declineEntityReminders(tx, directorUserId, now);
    if (referrerId) await recordReferral(tx, { referrerOrganizationId: referrerId, referredOrganizationId: organizationId, source: 'SIGNUP', actorUserId: directorUserId, now });
    // El exento del alta es una parte con su plazo (Sprint 5.18a2, decisiones 135 y 137): cuenta desde el alta (o desde el 1 de septiembre, si el curso aún no ha
    // empezado) y se avisa de su fecha a quien firma.
    const signupPeriod = academicYearFor(now);
    await grantExemptionLot(tx, { organizationId, kind: 'DEFAULT', source: 'ENTITY_SIGNUP', period: signupPeriod, cents: rules.exemptLimitCents, startsAt: courseExemptionStart(signupPeriod, now, now), months: rules.exemptionValidityMonths });
    await notifyGrantedLots(tx, organizationId, signupPeriod, now);
    // Quien crea la entidad acepta por ella sus condiciones y el contrato de encargo: queda quién, cuándo, en qué idioma y qué versión.
    await recordLegalAcceptances(tx, { userId: directorUserId, organizationId, source: 'alta', items: legal.items, now });
    // La segunda firma no existe hasta que esa persona acepta la invitación (el cargo viaja en ella): nadie pasa a firmar por una entidad
    // que no conoce solo porque alguien escriba su email.
    if (cosigner && cosignerCanonical) {
      const cosignerUserId = existingCosigner?.id ?? randomUUID();
      if (!existingCosigner) {
        await tx.user.create({ data: { id: cosignerUserId, name: cosigner.name, email: cosigner.email, canonicalEmail: cosignerCanonical, locale: input.contentLocale } });
      }
      const { locale: cosignerLocale } = await tx.user.findUniqueOrThrow({ where: { id: cosignerUserId }, select: { locale: true } });
      const cosignerKnown = existingCosigner ? await isKnownAccount(tx, cosignerUserId) : false;
      const { token } = await createInvitation(tx, { userId: cosignerUserId, organizationId, purpose: 'COSIGNER', roleLabel: cosigner.roleLabel, displayName: cosigner.name }, now);
      await queueAuthEmail(
        { db: tx, hmacSecret: context.hmacSecret, dispatch: (ids) => queued.push(...ids) },
        {
          template: 'auth.invitation',
          // A la dirección **de la cuenta** si ya existe: el email se busca por su forma canónica (sin alias `+…`) y lo tecleado puede ser otro buzón que el de esa cuenta.
          to: existingCosigner?.email ?? cosigner.email,
          locale: cosignerLocale,
          organizationId,
          payload: { url: invitationUrl(context.appUrl, cosignerLocale, token), hours: INVITATION_HOURS, organizationName: input.name, roleLabel: cosigner.roleLabel, inviterName: inviterDisplayName(input.director.name), privacyEmail: await privacyContactEmail(tx), inviteeKnown: cosignerKnown }
        }
      );
    }
    await tx.auditLog.create({
      data: {
        actorType: 'USER',
        actorUserId: directorUserId,
        organizationId,
        action: 'organization.registered',
        targetType: 'Organization',
        targetId: organizationId,
        metadataJson: {
          vertical: input.vertical,
          legalForm: input.legalForm,
          centerOwnership: ownershipFor(input),
          ley49: input.ley49,
          representationDeclaredAt: now.toISOString(),
          // Firma única desde el alta (decisión 95): queda cuándo se confirmó que la entidad asume esa responsabilidad, como al cambiar de modo en el panel.
          signatureMode: input.signatureMode,
          singleSignatureConfirmedAt: input.signatureMode === 'SINGLE' ? now.toISOString() : null,
          entityTermsVersion: legal.versions.entityTerms.version,
          entityTermsLocale: legal.versions.entityTerms.locale,
          processingContractVersion: legal.versions.processingContract.version,
          processingContractLocale: legal.versions.processingContract.locale
        }
      }
    });
    return { organizationId, slug: input.slug, directorUserId, directorNeedsVerification: !existingDirector, legal: legal.versions, acceptedAt: now };
  });
  context.dispatch(queued);
  return result;
}

/**
 * Reenvía la invitación pendiente de la persona cofirmante (aún sin aceptar). Lo decide quien llama tras `authorizeTenant` (DIRECTOR). Se comprueba y se crea
 * con la entidad bloqueada, en el mismo orden que el cambio de modo de firma: con firma única o con la Cofirma ya aceptada no se crea ninguna invitación nueva
 * (auditoría de seguridad del 5.2, N3). El email sale después de confirmar.
 */
export async function resendCosignerInvitation(db: Db, organizationId: string, context: Omit<RegistrationContext, 'sessionUserId' | 'locale'>): Promise<boolean> {
  const now = context.now ?? new Date();
  const created = await inTransaction(db, async (tx) => {
    await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, signatureMode: true, members: { where: { role: 'DIRECTOR' }, select: { user: { select: { name: true } } }, take: 1 } } });
    if (organization.signatureMode === 'SINGLE' || (await tx.organizationMember.count({ where: { organizationId, role: 'COSIGNER' } })) > 0) return null;
    const pending = (await listPendingCosignerInvitations(tx, organizationId)).at(-1);
    if (!pending) return null;
    const user = await tx.user.findUnique({ where: { id: pending.userId }, select: { id: true, email: true, locale: true, gdprAnonymizedAt: true } });
    if (!user || user.gdprAnonymizedAt) return null;
    const { token } = await createInvitation(tx, { userId: user.id, organizationId, purpose: 'COSIGNER', roleLabel: pending.roleLabel, displayName: pending.displayName }, now);
    return { user, organization, pending, token, privacyEmail: await privacyContactEmail(tx), known: await isKnownAccount(tx, user.id) };
  });
  if (!created) return false;
  const { user, organization, pending, token, privacyEmail, known } = created;
  const inviterName = inviterDisplayName(organization.members[0]?.user.name);
  return queueAuthEmail(
    { db, hmacSecret: context.hmacSecret, dispatch: context.dispatch },
    {
      template: 'auth.invitation',
      to: user.email,
      locale: user.locale,
      organizationId,
      payload: { url: invitationUrl(context.appUrl, user.locale, token), hours: INVITATION_HOURS, organizationName: organization.name, roleLabel: pending.roleLabel, inviterName, privacyEmail, inviteeKnown: known }
    }
  );
}
