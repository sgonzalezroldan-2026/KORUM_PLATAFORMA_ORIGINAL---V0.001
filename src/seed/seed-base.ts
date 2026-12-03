import type { Keyring } from '@/core/security/crypto';
import { fourteenDayDeadline } from '@/core/finance/fourteen-day-rule';
import { CONSOLE_CONFIDENTIALITY_VERSION } from '@/core/admin/console-confidentiality';
import { normalizeCanonicalEmail } from '@/core/security/email-normalizer';
import { sealSponsorTaxId, sponsorTaxIdHmac } from '@/core/tax/tax-id-vault';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { InitiativeFundingPlan } from './funding-plan';
import { seededPublicationDate, shiftDate, type SeedClock } from './seed-clock';
import type { KorumSeedData } from './seed-types';

/**
 * Datos de base de la semilla: reglas globales, usuarios, entidades con sus firmantes, iniciativas y comercios.
 * Todo con `upsert` sin actualización (`update: {}`): volver a ejecutar la semilla no pisa lo que ya exista.
 * Reciben la semilla ya desplazada al día de la carga (`shiftSeedData`) y su reloj (`SeedClock`).
 */

/** Fecha de la revisión KYB de las entidades en el calendario del archivo (antes de su primera campaña); se desplaza con el resto. */
const KYB_REVIEWED_AT_REFERENCE = new Date('2025-02-01T10:00:00.000Z');
export const SEED_ACTOR = 'seed';

export const SUPERADMIN_USER_ID = 'user-superadmin';
/**
 * Entidades de la demostración en modo publicidad (Sprint 5.16a, decisión del promotor del 2026-11-27): la principal, para que se sigan viendo las categorías,
 * la moderación y el cartel. Su declaración de que puede facturar con IVA queda registrada como si la hubiera hecho quien la dirige. Las demás empiezan en
 * donación, como cualquier entidad nueva (decisión 23).
 */
export const ADVERTISING_SEED_ORGANIZATIONS: ReadonlySet<string> = new Set(['CERVANTES']);

export const signerUserId = (organizationId: string, role: 'DIRECTOR' | 'COSIGNER') => `user-${organizationId.toLowerCase()}-${role.toLowerCase()}`;

/** Copia sin las claves indicadas (los datos de la semilla traen campos que no son columnas de la tabla). */
function omit<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

const canonical = normalizeCanonicalEmail;

export async function seedPlatformConfig(db: KorumPrismaClient, seed: KorumSeedData): Promise<void> {
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL', ...seed.globalRules }, update: {} });
  for (const tier of seed.medalsConfig) {
    await db.medalTierConfig.upsert({ where: { key: tier.key }, create: tier, update: {} });
  }
  for (const category of seed.globalCategories) {
    await db.globalCategory.upsert({
      where: { name: category.name },
      create: { name: category.name, icon: category.icon, rule: category.rule, sortOrder: category.sortOrder },
      update: {}
    });
  }
}

/** Usuarios (firmantes de cada entidad y Super-Admin de demostración), entidades, miembros y categorías propias. */
export async function seedOrganizations(db: KorumPrismaClient, seed: KorumSeedData, clock: SeedClock): Promise<void> {
  const KYB_REVIEWED_AT = shiftDate(clock, KYB_REVIEWED_AT_REFERENCE);
  // El compromiso de la consola no puede figurar aceptado antes de que existiera su texto: el día de la versión o el de la carga, lo que sea más tarde.
  const confidentialityAcceptedAt = new Date(Math.min(Date.now(), Math.max(clock.now.getTime(), Date.parse(`${CONSOLE_CONFIDENTIALITY_VERSION}T09:00:00Z`))));
  await db.user.upsert({
    where: { id: SUPERADMIN_USER_ID },
    create: {
      id: SUPERADMIN_USER_ID,
      name: 'Super-Admin de demostración',
      email: 'superadmin@korum.example',
      canonicalEmail: 'superadmin@korum.example',
      emailVerified: true,
      emailVerifiedAt: KYB_REVIEWED_AT,
      isSuperadmin: true,
      twoFactorEnabled: true,
      // Ya ha aceptado el compromiso de confidencialidad de la consola (decisión 94): la demostración entra directa.
      consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION,
      consoleConfidentialityAcceptedAt: confidentialityAcceptedAt
    },
    // Una base ya sembrada antes del Sprint 5.10c recibe el compromiso aceptado (con la versión vigente); el resto de la cuenta se conserva.
    update: { consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION, consoleConfidentialityAcceptedAt: confidentialityAcceptedAt }
  });

  for (const org of seed.schools) {
    for (const signer of org.signers) {
      const id = signerUserId(org.id, signer.role);
      await db.user.upsert({
        where: { id },
        create: {
          id,
          name: signer.name,
          email: signer.email,
          canonicalEmail: canonical(signer.email),
          emailVerified: true,
          emailVerifiedAt: KYB_REVIEWED_AT,
          twoFactorEnabled: true,
          locale: org.contentLocale,
          provinceCode: org.provinceCode,
          activeOrganizationId: org.id
        },
        update: {}
      });
    }

    const { signers, customCategories } = org;
    const columns = omit(org, ['signers', 'customCategories', 'categoryRuleOverrides', 'participationGroups', 'logoUrl', 'bannerUrl']);
    await db.organization.upsert({
      where: { id: org.id },
      create: {
        ...columns,
        paycometSplitId: `mock-split-${org.slug}`,
        kybReviewedAt: KYB_REVIEWED_AT,
        kybReviewedById: SUPERADMIN_USER_ID,
        ley49VerifiedAt: org.ley49 ? KYB_REVIEWED_AT : null,
        quotaPeriod: clock.academicYear,
        medalGrantUsedInTitle: org.medalGrantUsedInTitle ?? null,
        // Beca concedida en el curso (Sprint 5.18a): la entera de su nivel, la que repone la renovación.
        medalGrantCourseCents: seed.medalsConfig.find((tier) => tier.rank === org.medalRank)?.grantCents ?? 0,
        ...advertisingOf(org.id, KYB_REVIEWED_AT)
      },
      update: {}
    });
    // Una base sembrada antes de la decisión 183: se completa el domicilio fiscal de las entidades que aún no lo tienen (sin tocar el que alguien haya escrito).
    if (org.fiscalAddress) await db.organization.updateMany({ where: { id: org.id, fiscalAddress: null }, data: { fiscalAddress: org.fiscalAddress, ...(org.city ? { city: org.city } : {}), ...(org.postalCode ? { postalCode: org.postalCode } : {}) } });
    // Una base sembrada antes del Sprint 5.16a: la entidad principal pasa a publicidad (la migración las deja todas en donación).
    if (ADVERTISING_SEED_ORGANIZATIONS.has(org.id)) await db.organization.updateMany({ where: { id: org.id, sponsorVatDeclaredAt: null }, data: advertisingOf(org.id, KYB_REVIEWED_AT) });

    for (const signer of signers) {
      await db.organizationMember.upsert({
        where: { userId_organizationId_role: { userId: signerUserId(org.id, signer.role), organizationId: org.id, role: signer.role } },
        create: { userId: signerUserId(org.id, signer.role), organizationId: org.id, role: signer.role, roleLabel: signer.roleLabel },
        update: {}
      });
    }
    for (const category of customCategories) {
      await db.organizationCategory.upsert({
        where: { organizationId_name: { organizationId: org.id, name: category.name } },
        create: { organizationId: org.id, name: category.name, icon: category.icon, rule: category.rule, isCustom: true },
        update: {}
      });
    }
  }
}

/** Iniciativas (con su número fijo de la semilla), fecha de su primer cobro y progreso por curso. */
export async function seedInitiatives(db: KorumPrismaClient, seed: KorumSeedData, plans: InitiativeFundingPlan[]): Promise<void> {
  for (const initiative of seed.initiatives) {
    const plan = plans.find((candidate) => candidate.initiativeId === initiative.id);
    const closesAt = new Date(initiative.closesAt);
    // La fecha de publicación de la iniciativa 1 guarda el desplazamiento de la carga (`resolveSeedClock`): no cambiar sin cambiar ambos.
    const createdAt = seededPublicationDate(closesAt);
    const columns = omit(initiative, ['courses', 'schoolName', 'province', 'coverImage', 'beforeImage', 'afterImage', 'thanksMessage']);

    await db.initiative.upsert({
      where: { id: initiative.id },
      create: {
        ...columns,
        thanksMessage: initiative.thanksMessage ?? null,
        matchingSponsorName: initiative.matchingSponsorName ?? null,
        closesAt,
        voucherValidUntil: initiative.voucherValidUntil ? new Date(initiative.voucherValidUntil) : null,
        createdAt,
        firstPayinAt: plan?.firstPayinAt ?? null,
        // «KORUM cubre la pasarela» (decisión 174) va siempre con su fecha: en la semilla, la de publicación.
        gatewayCoveredAt: initiative.absorbsGatewayCostByKorum ? createdAt : null,
        // Todas las campañas de la semilla están publicadas: reservaron sus cupos en su curso. Cancelar una del curso actual los
        // devuelve a la entidad; una de un curso pasado cierra la reserva sin abonar nada (`releaseInitiativeQuotas`).
        quotaReservedAt: createdAt,
        quotaReservedExemptCents: initiative.defaultExemptAppliedCents,
        quotaReservedMedalCents: initiative.medalExemptAppliedCents,
        quotaReservedMaintCents: initiative.maintFeeCents,
        quotaReservedPeriod: initiative.academicYear
      },
      update: {}
    });
    await db.initiativeCourseProgress.createMany({
      data: initiative.courses.map((course) => ({ initiativeId: initiative.id, groupName: course.groupName, familiesCount: course.familiesCount })),
      skipDuplicates: true
    });
  }
}

/** El modo de los comercios de una entidad de la semilla: en publicidad, con la declaración de IVA de quien la dirige. */
function advertisingOf(organizationId: string, declaredAt: Date) {
  return ADVERTISING_SEED_ORGANIZATIONS.has(organizationId) ? { sponsorMode: 'ADVERTISING' as const, sponsorVatDeclaredAt: declaredAt, sponsorVatDeclaredById: signerUserId(organizationId, 'DIRECTOR') } : {};
}

/** Comercios amigos. El cobro de los aprobados lo registra `seed-funding`; aquí solo la ficha del comercio. */
export async function seedSponsors(db: KorumPrismaClient, seed: KorumSeedData, plans: InitiativeFundingPlan[], keyring: Keyring, hmacSecret: string): Promise<void> {
  for (const sponsor of seed.sponsors) {
    const plan = plans.find((candidate) => candidate.initiativeId === sponsor.initiativeId);
    const paidAt =
      plan?.payments.find((payment) => payment.sponsorId === sponsor.id)?.createdAt ?? plan?.poolPayins.find((payin) => payin.sponsorId === sponsor.id)?.paidAt ?? null;
    const columns = omit(sponsor, ['initiativeTitle', 'expiresAt', 'cif']);
    // El CIF de la semilla viene en claro y se guarda cifrado, como lo hará el alta real (Sprint 3.5). Si ya existía la fila, se completa.
    // Los comercios de la semilla pagaron como patrocinio con publicidad (antes del Sprint 5.16a), sin IVA de la entidad; su huella reconoce sus ampliaciones.
    const taxId = { ...sealSponsorTaxId(keyring, sponsor.organizationId, sponsor.cif), cifHmac: sponsorTaxIdHmac(hmacSecret, sponsor.organizationId, sponsor.cif) };
    // Sprint 5.16c: el que espera la moderación tiene sus 14 días (como muy pronto, desde el día de la carga, para que la demostración no lo admita sola al cargarla);
    // el admitido, su fecha de admisión (la de su cobro).
    const pending = sponsor.status === 'PENDING' && paidAt !== null;
    const admitted = (sponsor.status === 'APPROVED' || sponsor.status === 'CREDIT_POOL') && paidAt !== null;
    const deadline = pending ? new Date(Math.max(fourteenDayDeadline(paidAt).getTime(), fourteenDayDeadline(new Date()).getTime())) : null;
    await db.sponsor.upsert({
      where: { id: sponsor.id },
      create: { ...columns, ...taxId, mode: 'ADVERTISING', isMatchingPool: sponsor.isMatchingPool ?? false, expiresAt: new Date(sponsor.expiresAt), paidAt, ...(deadline ? { decisionDeadlineAt: deadline } : {}), ...(admitted ? { admittedAt: paidAt } : {}) },
      update: {}
    });
    if (deadline) await db.sponsor.updateMany({ where: { id: sponsor.id, status: 'PENDING', decisionDeadlineAt: null }, data: { decisionDeadlineAt: deadline } });
    await db.sponsor.updateMany({ where: { id: sponsor.id, cifEnc: null }, data: taxId });
    await db.sponsor.updateMany({ where: { id: sponsor.id, cifHmac: null }, data: { cifHmac: taxId.cifHmac } });
  }
}

/** Tras insertar filas con `id` fijo, la secuencia debe continuar después del mayor para que las altas nuevas no choquen. */
export async function resetSequences(db: KorumPrismaClient, schema: string): Promise<void> {
  const tables: Array<[string, Promise<{ _max: { id: number | null } }>]> = [
    ['Initiative', db.initiative.aggregate({ _max: { id: true } })],
    ['Sponsor', db.sponsor.aggregate({ _max: { id: true } })],
    ['Idea', db.idea.aggregate({ _max: { id: true } })]
  ];
  for (const [table, aggregate] of tables) {
    const max = (await aggregate)._max.id ?? 1;
    await db.$queryRawUnsafe(`SELECT setval(pg_get_serial_sequence(format('%I.%I', $1::text, $2::text), 'id'), $3::bigint)`, schema, table, max);
  }
}
