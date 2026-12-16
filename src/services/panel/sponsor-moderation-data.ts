import { bpsOf } from '@/core/finance/money';
import { needsDecision, sortForModeration, type SponsorModerationStatus } from '@/core/sponsors/sponsor-moderation-rules';
import { creditPoolDeadline, isEligibleTarget, RENEWAL_LINK_DAYS, renewalWindowOpen, type SponsorRenewalRule } from '@/core/sponsors/sponsor-reassignment-rules';
import { SPONSOR_FEE_VAT_BPS, type SponsorLevel } from '@/core/sponsors/sponsorship-rules';
import type { Keyring } from '@/core/security/crypto';
import { openSponsorTaxId } from '@/core/tax/tax-id-vault';
import type { KorumPrismaClient } from '@/lib/prisma';
import { listModerationSponsors, loadSponsorRenewalContext, type ModerationSponsorRow } from '@/repositories/sponsor-moderation.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { publicLogoSrc } from '@/services/portal/achievements-data';

/**
 * Comercios de la bandeja de aprobaciones (Sprint 4.2b) ya preparados para la vista: fechas en ISO, importes en céntimos y el logotipo solo si es
 * público. Lo que se devolvería al rechazar sale de lo cobrado (`totalChargedCents`), que es exactamente lo que vuelve al comercio.
 *
 * Desde el Sprint 5.16b (decisión 52, `L-040`), en los dos modos, el contacto con la dirección y la web; en publicidad, además los datos de la factura que
 * la entidad le emite (razón social, NIF y domicilio fiscal, primeras capas §3). El NIF se abre aquí, en el servidor, solo para una persona firmante (no
 * para el Super-Admin, que entra a ayudar) y solo de un comercio vigente o por decidir.
 */

export interface ModerationSponsorView {
  id: number;
  name: string;
  sector: string;
  level: SponsorLevel;
  status: SponsorModerationStatus;
  needsDecision: boolean;
  amountCents: number;
  feeCents: number;
  vatCents: number;
  refundCents: number;
  matching: boolean;
  promo: string;
  code: string;
  contactPerson: string;
  phone: string;
  email: string;
  /** Dirección y web del comercio (vacías en pagos anteriores al Sprint 5.16b o si no la dejó). */
  address: string;
  website: string;
  /** Modo con el que pagó: en donación no hay categoría, ventaja ni moderación. */
  mode: 'DONATION' | 'ADVERTISING';
  /** Solo en donación: la entidad quitó su nombre de «Gracias a…». */
  thanksHidden: boolean;
  /** Solo en publicidad: a quién y a qué domicilio emite la entidad su factura, y con qué NIF (`null` si no se enseña). */
  billing: { name: string; address: string; taxId: string | null } | null;
  autoRenew: boolean;
  paidAt: string | null;
  expiresAt: string;
  logoSrc: string | null;
  initiative: { id: number; title: string; walletEscrowId: string; status: string } | null;
  /** Dónde está ahora su dinero (Sprint 4.2d): lo que sigue en su campaña de origen, lo llevado a otras y lo que espera en la bolsa (y hasta cuándo). */
  money: {
    originCents: number;
    placed: Array<{ initiativeId: number; title: string; walletEscrowId: string; amountCents: number }>;
    poolCents: number;
    poolDeadline: string | null;
    /** En el Fondo de actividades de la entidad, aún sin liquidar (Sprint 4.2f). */
    fundCents: number;
  };
  /** Su pago llegó con la campaña ya cerrada: su dinero espera en su bolsa a que la entidad decida (Sprint 4.2f). */
  lateCharge: boolean;
  /** Patrocinio de un colegio con ánimo de lucro sin campaña (Sprint 5.22b, decisión 244): al admitirse va a su Fondo de actividades. */
  schoolFund: boolean;
  /** No marcó «renovar cada año» y aún se le puede enviar la invitación de este año (una sola vez, Sprint 4.2f). */
  renewalInvitable: boolean;
  /** Ya se le envió la invitación de este año. */
  renewalInvitedAt: string | null;
  /** Es la renovación de un año anterior. */
  isRenewal: boolean;
  /** Ya ha pagado la renovación del año siguiente. */
  renewed: boolean;
  /** Se le puede (re)enviar el enlace de pago de la renovación hoy. */
  renewalOpen: boolean;
  /** Renueva cada año pero aún es pronto: desde cuándo se le podrá enviar el enlace (30 días antes de que caduque). */
  renewalOpensAt: string | null;
  /** Campañas a las que el centro puede llevar lo que espera en la bolsa (dentro de la ventana de su cobro), con su cierre. */
  assignable: Array<{ id: number; title: string; closesAt: string }>;
  /** Publicidad pendiente (Sprint 5.16c, decisión 78): hasta cuándo decide la entidad; si calla, queda admitido. */
  decisionDeadline: string | null;
  /** Quedó admitido porque la entidad no decidió en 14 días. */
  admittedTacitly: boolean;
  /** Solo en publicidad y ya admitido: la factura que le debe la entidad (decisión 120) y cuándo la subió (`null`: pendiente). */
  entityInvoice: { uploadedAt: string | null; vatCents: number } | null;
  /** Se dio de baja de los emails de renovación (decisión 122): no se le puede enviar el enlace ni la invitación. */
  renewalOptedOut: boolean;
  /** Renovación pagada dos veces que el comercio aún puede recuperar: hasta cuándo (decisión 25). */
  duplicateHeldUntil: string | null;
}

type RenewalContext = Awaited<ReturnType<typeof loadSponsorRenewalContext>>;

/** El NIF de la factura de la entidad. Si no se puede abrir (una clave retirada), la tarjeta sigue sin él en lugar de romper la bandeja. */
function billingTaxId(keyring: Keyring, sponsor: { organizationId: string; cifEnc: string; cifKeyVersion: number | null }): string | null {
  try {
    return openSponsorTaxId(keyring, sponsor);
  } catch {
    return null;
  }
}

function view(row: ModerationSponsorRow, context: RenewalContext, now: Date, keyring: Keyring | null): ModerationSponsorView {
  const admitted = (row.status === 'APPROVED' || row.status === 'CREDIT_POOL') && row.paidAt !== null;
  const active = admitted && row.renewals.length === 0;
  const optedOut = row.renewalOptOutAt !== null;
  // Un comercio que dona, una ampliación o un año de una entidad que volvió a donación no se renuevan: el panel no lo ofrece (Sprint 5.16a).
  const renewableKind = row.mode === 'ADVERTISING' && row.amplifiesId === null && row.organization.sponsorMode === 'ADVERTISING';
  const renewable = active && renewableKind && row.autoRenew && !optedOut;
  const opensAt = new Date(row.expiresAt.getTime() - RENEWAL_LINK_DAYS * 86_400_000);
  const status = row.status as SponsorModerationStatus;
  // De un comercio ya cerrado (no admitido o devuelto) la entidad no necesita el contacto: no se envía al navegador (minimización).
  const closed = status === 'REJECTED' || status === 'REFUNDED';
  return {
    id: row.id,
    name: row.name,
    sector: row.sector,
    level: row.categoryLevel as SponsorLevel,
    status,
    // Un comercio cuyo cobro se devolvió por otra vía (contracargo) ya no pide decisión aunque siga `PENDING`.
    needsDecision: needsDecision(row) && row.contribution?.status === 'COMPLETED',
    amountCents: row.amountCents,
    feeCents: row.feeGeneratedCents,
    vatCents: bpsOf(row.feeGeneratedCents, SPONSOR_FEE_VAT_BPS),
    refundCents: row.contribution?.totalChargedCents ?? 0,
    matching: row.isMatchingPool,
    promo: row.promo,
    code: row.code,
    contactPerson: closed ? '' : row.contactPerson,
    phone: closed ? '' : row.phone,
    email: closed ? '' : row.email,
    address: closed ? '' : row.address,
    website: closed ? '' : row.website,
    mode: row.mode,
    thanksHidden: row.thanksHiddenAt !== null,
    billing:
      row.mode === 'ADVERTISING' && !closed
        ? { name: row.billingName || row.name, address: row.billingAddress || row.address, taxId: keyring && row.cifEnc ? billingTaxId(keyring, { organizationId: row.organizationId, cifEnc: row.cifEnc, cifKeyVersion: row.cifKeyVersion }) : null }
        : null,
    autoRenew: row.autoRenew,
    paidAt: row.paidAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    logoSrc: publicLogoSrc(row.logoFile),
    initiative: row.initiative,
    money: moneyOf(row, context),
    isRenewal: row.renewedFromId !== null,
    renewed: row.renewals.length > 0,
    renewalOpen: renewable && renewalWindowOpen(row.expiresAt, now),
    renewalOpensAt: renewable && now.getTime() < opensAt.getTime() ? opensAt.toISOString() : null,
    lateCharge: row.status === 'PENDING' && row.renewedFromId === null && row.initiative !== null && row.amountCents > 0 && row.reassignedCents >= row.amountCents,
    schoolFund: row.initiative === null && row.renewedFromId === null,
    renewalInvitable: active && renewableKind && !row.autoRenew && !optedOut && row.renewalInvitedAt === null && renewalWindowOpen(row.expiresAt, now),
    renewalInvitedAt: row.renewalInvitedAt?.toISOString() ?? null,
    assignable:
      status === 'CREDIT_POOL' && row.contribution && row.duplicateHeldUntil === null
        ? context.targets.filter((target) => isEligibleTarget(target, row.contribution?.createdAt ?? now, now)).map((target) => ({ id: target.id, title: target.title, closesAt: target.closesAt.toISOString() }))
        : [],
    decisionDeadline: row.status === 'PENDING' ? (row.decisionDeadlineAt?.toISOString() ?? null) : null,
    admittedTacitly: row.admittedTacitly,
    entityInvoice: admitted && row.mode === 'ADVERTISING' && row.entityVatCents > 0 && row.duplicateHeldUntil === null ? { uploadedAt: row.entityInvoiceAt?.toISOString() ?? null, vatCents: row.entityVatCents } : null,
    renewalOptedOut: optedOut,
    duplicateHeldUntil: row.duplicateHeldUntil?.toISOString() ?? null
  };
}

function moneyOf(row: ModerationSponsorRow, context: RenewalContext): ModerationSponsorView['money'] {
  const poolCents = Math.max(0, context.poolCents.get(row.id) ?? 0);
  const failedOrigin = row.initiative !== null && ['REFUNDING', 'CANCELLED', 'REFUNDED'].includes(row.initiative.status);
  return {
    originCents: row.renewedFromId === null && !failedOrigin ? row.amountCents - row.reassignedCents : 0,
    placed: row.allocations.map((allocation) => ({ initiativeId: allocation.initiative.id, title: allocation.initiative.title, walletEscrowId: allocation.initiative.walletEscrowId, amountCents: allocation.amountCents })),
    poolCents,
    poolDeadline: row.creditPoolAt && row.contribution ? creditPoolDeadline({ paidAt: row.contribution.createdAt, creditPoolAt: row.creditPoolAt }, context.creditPoolMaxDays).toISOString() : null,
    fundCents: Math.max(0, context.fundCents.get(row.id) ?? 0)
  };
}

export async function loadSponsorModeration(
  db: KorumPrismaClient,
  actor: SessionActor,
  organizationId: string,
  now: Date = new Date(),
  /** Para abrir el NIF de la factura de la entidad. Sin él (o para el Super-Admin), el NIF no se enseña. */
  keyring: Keyring | null = null
): Promise<{ open: ModerationSponsorView[]; closed: ModerationSponsorView[]; rule: SponsorRenewalRule; mode: 'DONATION' | 'ADVERTISING'; creditPoolMaxDays: number; forProfitSchool: boolean }> {
  const [{ open, closed }, context] = await Promise.all([listModerationSponsors(db, actor, organizationId), loadSponsorRenewalContext(db, actor, organizationId, now)]);
  // Solo quien firma por la entidad emite su factura: el Super-Admin entra al panel a ayudar, no a facturar.
  const signer = actor.kind === 'user' && !actor.isSuperadmin && actor.memberships.some((membership) => membership.organizationId === organizationId && (membership.role === 'DIRECTOR' || membership.role === 'COSIGNER'));
  const toView = (row: ModerationSponsorRow) => view(row, context, now, signer ? keyring : null);
  return { open: sortForModeration(open.map(toView)), closed: closed.map(toView), rule: context.rule, mode: context.mode, creditPoolMaxDays: context.creditPoolMaxDays, forProfitSchool: context.forProfitSchool };
}
