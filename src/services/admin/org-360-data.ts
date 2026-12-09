import { pickTariffValues, type TariffValues } from '@/core/admin/org-360-rules';
import { ownDebtRules, type DebtRules } from '@/core/finance/entity-debt-rules';
import { effectiveGatewayRates, ownGatewayRates } from '@/core/finance/gateway-rates';
import { loadOrganizationExemptSlots, type OrganizationExemptSlotsView } from './exempt-slots-cap.service';
import { loadOrgStanding, type OrgStandingView } from './org-standing-data';
import { kybReadiness, type KybReadiness } from '@/core/panel/entity-settings-rules';
import { maskEmail } from '@/core/panel/team-rules';
import { daysBefore, RETENTION } from '@/core/privacy/retention-policy';
import type { Db } from '@/lib/db';
import { loadBiSnapshot, type BiSnapshot } from './bi-snapshot';
import { loadBreachCandidates, type BreachCandidate } from './entity-breach-debts.service';

/**
 * Lecturas de la ficha 360º (Sprint 5.2). Quien llama ya pasó `authorizeSuperadmin`. Lo personal sale recortado: el email de quien firma, a medias; el IBAN,
 * solo sus últimos cuatro dígitos; de un documento del titular, solo su tipo y su fecha (abrirlo es una operación aparte, con registro). Las cifras de
 * negocio salen del mismo BI de `/admin` filtrado por entidad, así que no pueden diferir de las de las tablas.
 */

export type { TariffValues };

export interface OrgSeatView {
  id: number;
  role: 'DIRECTOR' | 'COSIGNER';
  roleLabel: string | null;
  name: string;
  maskedEmail: string;
  twoFactor: boolean;
  /** Desde cuándo tiene el cargo: sirve para ver quién es nuevo desde una baja. */
  since: string;
}

export interface OrgCategoryView {
  name: string;
  icon: string;
  rule: 'EXEMPT' | 'BRACKETS';
  /** `GLOBAL`: tal como la define la plataforma; `OVERRIDE`: una global con la regla de esta entidad; `CUSTOM`: propia de la entidad. */
  source: 'GLOBAL' | 'OVERRIDE' | 'CUSTOM';
}

export interface OrgInvoiceView {
  id: number;
  invoiceNumber: string;
  issuedAt: string;
  invoiceType: string;
  concept: string;
  totalAmountCents: number;
  verifactuStatus: string;
}

export interface Org360View {
  organization: {
    id: string;
    slug: string;
    name: string;
    legalName: string;
    legalForm: string;
    vertical: string;
    province: string;
    city: string | null;
    postalCode: string | null;
    /** Calle y número del domicilio fiscal (decisión 183); con el código postal, el municipio y la provincia, la dirección de la factura de KORUM. `null`: aún sin indicar. */
    fiscalAddress: string | null;
    cif: string | null;
    /** `ES•• •••• 1234`: solo los últimos cuatro caracteres. */
    ibanHint: string | null;
    walletId: string;
    splitConfigured: boolean;
    kybStatus: 'PENDING' | 'SUBMITTED' | 'VERIFIED' | 'REJECTED';
    kybSubmittedAt: string | null;
    kybReviewedAt: string | null;
    kybReviewNote: string | null;
    ley49: boolean;
    ley49VerifiedAt: string | null;
    medalRank: number;
    completedThisYear: number;
    completedHistorical: number;
    activeSponsorsCount: number;
    historicalSponsorsCount: number;
    archived: boolean;
    /** Cuántas firmas exige la entidad (la elige ella misma): solo se consulta, el Super-Admin no la cambia. */
    signatureMode: 'DOUBLE' | 'SINGLE';
  };
  documents: Array<{ id: number; kind: string; createdAt: string }>;
  readiness: KybReadiness;
  seats: OrgSeatView[];
  handover: { id: string; role: 'DIRECTOR' | 'COSIGNER'; expiresAt: string; expired: boolean } | null;
  customRules: boolean;
  tariffs: TariffValues;
  /**
   * Lo que este curso conserva la entidad mientras un cambio que lo empeora espera a la renovación (decisión 87, Sprint 5.18). El formulario enseña en `tariffs` lo
   * decidido (para que guardar otra vez no lo deshaga) y aquí lo que vale hasta entonces. `null`: nada pendiente.
   */
  courseKept: { exemptLimitCents: number | null; maintAnnualCapCents: number | null } | null;
  globalTariffs: TariffValues;
  /** Meta máxima (Sprint 5.18b, decisión 146): la propia de la entidad, si la tiene, y la global. `null`: sin ella. */
  goalCap: { ownCents: number | null; globalCents: number | null };
  /**
   * Coste de PAYCOMET que aplica a la entidad (el propio, si lo tiene, o el global; Sprint 5.20a2, decisión 172), para avisar si la tarifa de entradas o vales de la
   * entidad no lo cubre (Sprint 5.18b, decisión 147).
   */
  gateway: { pctBps: number; fixedCents: number };
  /** Coste de PAYCOMET propio de la entidad (`null`: sigue el global) y el global (Sprint 5.20a2, decisiones 167 y 172). */
  gatewayRates: { own: { pctBps: number; fixedCents: number } | null; global: { pctBps: number; fixedCents: number } };
  /** Coste por devolución de PAYCOMET propio de la entidad (`null`: sigue el general) y el general (Sprint 5.20c2b, decisiones 187 y 208). */
  refundFee: { ownCents: number | null; globalCents: number };
  /** Umbrales de las deudas propios de la entidad (`null`: sigue los generales) y los generales (Sprint 5.20c2b, decisión 209). */
  debtRules: { own: DebtRules | null; global: DebtRules };
  /** Campañas al 0 % por curso (Sprint 5.20a2, decisiones 166 y 169 a 171): el tope propio, el global y las que ya ocupan plaza en el curso. */
  exemptSlots: OrganizationExemptSlotsView;
  categories: OrgCategoryView[];
  invoices: OrgInvoiceView[];
  /** Emails directos de KORUM a la entidad de los últimos 12 meses, el más reciente primero (`L-054`). */
  directMessages: Array<{ id: number; subject: string; message: string; recipients: number; sentAt: string }>;
  business: BiSnapshot;
  /** Suspensión, dinero de lo suspendido y baja o cierre (Sprint 5.10d). */
  standing: OrgStandingView;
  /** Iniciativas en las que el Super-Admin puede poner una deuda por incumplimiento, con el tope de las de al 0 % (Sprint 5.20c3, decisiones 196 y 213). */
  breachCandidates: BreachCandidate[];
}

/** El IBAN de la entidad a medias (país y últimos cuatro), para reconocer la cuenta sin enseñarla entera. */
export const ibanHint = (iban: string | null) => {
  if (!iban) return null;
  const compact = iban.replace(/\s+/g, '');
  return compact.length < 8 ? '••••' : `${compact.slice(0, 2)}•• •••• ${compact.slice(-4)}`;
};

const MAX_INVOICES = 100;
const MAX_DIRECT_MESSAGES = 50;

export async function loadOrganization360(db: Db, organizationId: string, now: Date = new Date()): Promise<Org360View | null> {
  const organization = await db.organization.findUnique({ where: { id: organizationId } });
  if (!organization) return null;
  const [documents, members, handover, globalConfig, globalCategories, ownCategories, invoices, directMessages, business, standing, exemptSlots, breachCandidates] = await Promise.all([
    db.kybDocument.findMany({ where: { organizationId, replacedAt: null }, orderBy: { id: 'asc' }, select: { id: true, kind: true, createdAt: true } }),
    db.organizationMember.findMany({ where: { organizationId, role: { in: ['DIRECTOR', 'COSIGNER'] }, user: { gdprAnonymizedAt: null } }, orderBy: { id: 'asc' }, select: { id: true, role: true, roleLabel: true, createdAt: true, user: { select: { name: true, email: true, twoFactorEnabled: true } } } }),
    db.signerHandover.findFirst({ where: { organizationId, status: 'INVITED' }, select: { id: true, role: true, expiresAt: true } }),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } }),
    db.globalCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { name: true, icon: true, rule: true } }),
    db.organizationCategory.findMany({ where: { organizationId }, orderBy: { id: 'asc' }, select: { name: true, icon: true, rule: true, isCustom: true } }),
    // Las facturas completas a la entidad y a sus comercios, con sus rectificativas: las simplificadas de cada compra son de quien compra y no caben aquí.
    db.invoice.findMany({ where: { organizationId, invoiceType: { in: ['F1', 'R1'] } }, orderBy: { id: 'desc' }, take: MAX_INVOICES, select: { id: true, invoiceNumber: true, issuedAt: true, invoiceType: true, concept: true, totalAmountCents: true, verifactuStatus: true } }),
    // Lo que la purga aún no ha borrado, pero nunca más de 12 meses aunque la purga se retrase.
    db.platformDirectMessage.findMany({ where: { organizationId, createdAt: { gte: daysBefore(now, RETENTION.directMessageDays) } }, orderBy: { id: 'desc' }, take: MAX_DIRECT_MESSAGES, select: { id: true, subject: true, message: true, recipients: true, createdAt: true } }),
    loadBiSnapshot(db, { organizationId }),
    loadOrgStanding(db, organizationId, now),
    loadOrganizationExemptSlots(db, organizationId, now),
    loadBreachCandidates(db, organizationId)
  ]);

  // Una categoría propia con el mismo nombre que una global manda sobre ella (como en el Estudio).
  const byName = new Map<string, OrgCategoryView>(globalCategories.map((category) => [category.name, { ...category, source: 'GLOBAL' }]));
  for (const category of ownCategories) byName.set(category.name, { name: category.name, icon: category.icon, rule: category.rule, source: byName.has(category.name) ? 'OVERRIDE' : 'CUSTOM' });

  return {
    organization: {
      id: organization.id,
      slug: organization.slug,
      name: organization.name,
      legalName: organization.legalName,
      legalForm: organization.legalForm,
      vertical: organization.vertical,
      province: organization.province,
      city: organization.city,
      postalCode: organization.postalCode,
      fiscalAddress: organization.fiscalAddress,
      cif: organization.cif,
      ibanHint: ibanHint(organization.iban),
      walletId: organization.walletId,
      splitConfigured: organization.paycometSplitId !== null,
      kybStatus: organization.kybStatus,
      kybSubmittedAt: organization.kybSubmittedAt?.toISOString() ?? null,
      kybReviewedAt: organization.kybReviewedAt?.toISOString() ?? null,
      kybReviewNote: organization.kybReviewNote,
      ley49: organization.ley49,
      ley49VerifiedAt: organization.ley49VerifiedAt?.toISOString() ?? null,
      medalRank: organization.medalRank,
      completedThisYear: organization.completedThisYear,
      completedHistorical: organization.completedHistorical,
      activeSponsorsCount: organization.activeSponsorsCount,
      historicalSponsorsCount: organization.historicalSponsorsCount,
      archived: organization.archivedAt !== null,
      signatureMode: organization.signatureMode
    },
    documents: documents.map((document) => ({ id: document.id, kind: document.kind, createdAt: document.createdAt.toISOString() })),
    readiness: kybReadiness({ ley49: organization.ley49, cif: organization.cif, currentKinds: documents.map((document) => document.kind) }),
    seats: members.map((member) => ({ id: member.id, role: member.role as 'DIRECTOR' | 'COSIGNER', roleLabel: member.roleLabel, name: member.user.name, maskedEmail: maskEmail(member.user.email), twoFactor: member.user.twoFactorEnabled, since: member.createdAt.toISOString() })),
    handover: handover ? { id: handover.id, role: handover.role as 'DIRECTOR' | 'COSIGNER', expiresAt: handover.expiresAt.toISOString(), expired: handover.expiresAt <= now } : null,
    customRules: organization.customRules,
    tariffs: {
      ...pickTariffValues(organization),
      exemptLimitCents: organization.exemptLimitNextCents ?? organization.exemptLimitCents,
      maintAnnualCapCents: organization.maintAnnualCapNextCents ?? organization.maintAnnualCapCents
    },
    courseKept:
      organization.exemptLimitNextCents === null && organization.maintAnnualCapNextCents === null
        ? null
        : {
            exemptLimitCents: organization.exemptLimitNextCents === null ? null : organization.exemptLimitCents,
            maintAnnualCapCents: organization.maintAnnualCapNextCents === null ? null : organization.maintAnnualCapCents
          },
    globalTariffs: pickTariffValues(globalConfig),
    goalCap: { ownCents: organization.maxGoalCents, globalCents: globalConfig.maxGoalCents },
    gateway: effectiveGatewayRates(globalConfig, organization),
    gatewayRates: { own: ownGatewayRates(organization), global: { pctBps: globalConfig.gatewayPctBps, fixedCents: globalConfig.gatewayFixedCents } },
    refundFee: { ownCents: organization.refundFeeCents, globalCents: globalConfig.refundFeeCents },
    debtRules: {
      own: ownDebtRules(organization),
      global: { termDays: globalConfig.debtTermDays, fullCollectionDays: globalConfig.debtFullCollectionDays, smallCents: globalConfig.debtSmallCents, inTermBps: globalConfig.debtInTermBps, overdueBps: globalConfig.debtOverdueBps }
    },
    exemptSlots,
    categories: [...byName.values()],
    invoices: invoices.map((invoice) => ({ ...invoice, issuedAt: invoice.issuedAt.toISOString() })),
    directMessages: directMessages.map((row) => ({ id: row.id, subject: row.subject, message: row.message, recipients: row.recipients, sentAt: row.createdAt.toISOString() })),
    business,
    standing,
    breachCandidates
  };
}

export interface OrgListRow {
  id: string;
  slug: string;
  name: string;
  province: string;
  vertical: string;
  kybStatus: 'PENDING' | 'SUBMITTED' | 'VERIFIED' | 'REJECTED';
  kybSubmittedAt: string | null;
  medalRank: number;
  archived: boolean;
}

/** Entidades para elegir ficha: las que esperan revisión primero y, entre ellas, la que lleva más tiempo esperando. */
export async function listOrganizationsForConsole(db: Db): Promise<OrgListRow[]> {
  const rows = await db.organization.findMany({ orderBy: [{ name: 'asc' }], select: { id: true, slug: true, name: true, province: true, vertical: true, kybStatus: true, kybSubmittedAt: true, medalRank: true, archivedAt: true } });
  return rows.map((row) => ({ ...row, kybSubmittedAt: row.kybSubmittedAt?.toISOString() ?? null, archived: row.archivedAt !== null }));
}
