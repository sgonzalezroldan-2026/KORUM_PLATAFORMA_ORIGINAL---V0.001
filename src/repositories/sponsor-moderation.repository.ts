import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { PAID_RENEWAL_WHERE } from '@/core/sponsors/sponsor-mode-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { CLOSED_SPONSORS_SHOWN } from '@/core/sponsors/sponsor-moderation-rules';
import { DEFAULT_CREDIT_POOL_MAX_DAYS } from '@/core/sponsors/sponsor-reassignment-rules';
import type { Prisma } from '@/generated/prisma/client';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, type SessionActor } from './tenant-guard';

/**
 * Lecturas de los comercios amigos en la bandeja de aprobaciones (Sprint 4.2b, `id="sch-sponsors-moderation-list"`). Autoriza primero
 * (`DIRECTOR` o `COSIGNER` de **esa** entidad; el Super-Admin entra con registro y en solo lectura) y elige cada campo. La entidad ve el contacto del
 * comercio que la patrocina (como en el prototipo), con su dirección y su web desde el Sprint 5.16b (decisión 52), su nivel y su fee. El CIF cifrado solo
 * sale hacia el servicio, que lo abre únicamente para quien firma y en publicidad (la entidad emite su factura); nunca llega cifrado a la vista. Solo comercios **cobrados**: un pago que no se
 * completó no pide ninguna decisión y se purga a los 30 días.
 */

const SPONSOR_VIEW = {
  id: true,
  name: true,
  sector: true,
  categoryLevel: true,
  amountCents: true,
  feeGeneratedCents: true,
  isMatchingPool: true,
  promo: true,
  code: true,
  contactPerson: true,
  phone: true,
  email: true,
  address: true,
  website: true,
  billingName: true,
  billingAddress: true,
  thanksHiddenAt: true,
  organizationId: true,
  cifEnc: true,
  cifKeyVersion: true,
  autoRenew: true,
  renewalInvitedAt: true,
  // Sprint 5.16c: el plazo para decidir, la admisión sin decisión, la factura de la entidad, la baja de los emails y la renovación retenida.
  decisionDeadlineAt: true,
  admittedTacitly: true,
  entityVatCents: true,
  entityInvoiceAt: true,
  renewalOptOutAt: true,
  duplicateHeldUntil: true,
  // Modo del pago y ampliación (Sprint 5.16a): solo se renueva un año de publicidad de una entidad que sigue en publicidad.
  mode: true,
  amplifiesId: true,
  organization: { select: { sponsorMode: true } },
  paidAt: true,
  expiresAt: true,
  status: true,
  logoFile: { select: { id: true, visibility: true, deletedAt: true } },
  initiative: { select: { id: true, title: true, walletEscrowId: true, status: true } },
  contribution: { select: { status: true, totalChargedCents: true, createdAt: true } },
  // Renovación y reasignación (Sprint 4.2d): dónde está su dinero ahora y si ya ha renovado.
  reassignedCents: true,
  creditPoolAt: true,
  renewedFromId: true,
  allocations: { where: { withdrawnAt: null }, orderBy: { id: 'asc' }, select: { amountCents: true, initiative: { select: { id: true, title: true, walletEscrowId: true } } } },
  renewals: { where: PAID_RENEWAL_WHERE, select: { id: true }, take: 1 }
} satisfies Prisma.SponsorSelect;

export async function listModerationSponsors(db: KorumPrismaClient, actor: SessionActor, organizationId: string) {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'sponsor.moderation_list', targetType: 'Organization' });
  const [open, closed] = await Promise.all([
    db.sponsor.findMany({ where: { organizationId, paidAt: { not: null }, status: { in: ['PENDING', 'APPROVED', 'CREDIT_POOL'] } }, orderBy: { id: 'asc' }, select: SPONSOR_VIEW }),
    db.sponsor.findMany({ where: { organizationId, paidAt: { not: null }, status: { in: ['REJECTED', 'REFUNDED'] } }, orderBy: { id: 'desc' }, take: CLOSED_SPONSORS_SHOWN, select: SPONSOR_VIEW })
  ]);
  return { open, closed };
}

/**
 * Lo que necesita la renovación y la reasignación en la bandeja (Sprint 4.2d): la regla de la entidad, el plazo máximo de la bolsa, lo que cada comercio
 * tiene en ella (según el libro) y las campañas a las que el centro puede llevarlo. Mismo permiso que la bandeja.
 */
export async function loadSponsorRenewalContext(db: KorumPrismaClient, actor: SessionActor, organizationId: string, now: Date) {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'sponsor.moderation_list', targetType: 'Organization' });
  const [organization, config, pools, funds, targets] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { sponsorRenewalRule: true, sponsorMode: true, legalForm: true } }),
    db.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: { creditPoolMaxDays: true } }),
    db.escrowLedgerEntry.groupBy({ by: ['sponsorId', 'direction'], where: { account: 'SPONSOR_CREDIT_POOL', organizationId }, _sum: { amountCents: true } }),
    // Lo que cada comercio tiene en el Fondo de actividades de la entidad (Sprint 4.2f), sin liquidar.
    db.escrowLedgerEntry.groupBy({ by: ['sponsorId', 'direction'], where: { account: 'ORG_ACTIVITY_FUND', organizationId }, _sum: { amountCents: true } }),
    db.initiative.findMany({ where: { organizationId, status: 'FUNDRAISING', format: 'BUDGET', closesAt: { gt: now } }, orderBy: [{ closesAt: 'asc' }, { id: 'asc' }], select: { id: true, title: true, closesAt: true } })
  ]);
  const bySponsor = (rows: typeof pools) => {
    const balances = new Map<number, number>();
    for (const row of rows) {
      if (row.sponsorId === null) continue;
      const amount = row._sum.amountCents ?? 0;
      balances.set(row.sponsorId, (balances.get(row.sponsorId) ?? 0) + (row.direction === 'CREDIT' ? amount : -amount));
    }
    return balances;
  };
  return { rule: organization.sponsorRenewalRule, mode: organization.sponsorMode, creditPoolMaxDays: config?.creditPoolMaxDays ?? DEFAULT_CREDIT_POOL_MAX_DAYS, poolCents: bySponsor(pools), fundCents: bySponsor(funds), targets: isForProfitSchool(organization.legalForm) ? [] : targets, forProfitSchool: isForProfitSchool(organization.legalForm) };
}

export type ModerationSponsorRow = Awaited<ReturnType<typeof listModerationSponsors>>['open'][number];

/**
 * Cuántas decisiones esperan en «Aprobaciones»: comercios cobrados sin revisar, propuestas de idea nuevas e ideas en la doble firma. Es el contador de la
 * pestaña del panel (revisión de experiencia del 4.2a). Mismo permiso que la bandeja: quien no puede verla no ve tampoco el número.
 */
export async function countPendingApprovals(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<number> {
  // El Super-Admin no decide por la entidad: sin contador, y sin una fila de auditoría más en cada página del panel que abre.
  if (actor.kind === 'user' && actor.isSuperadmin) return 0;
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'approvals.count', targetType: 'Organization' });
  const [sponsors, ideas] = await Promise.all([
    db.sponsor.count({ where: { organizationId, status: 'PENDING', paidAt: { not: null }, contribution: { status: 'COMPLETED' } } }),
    db.idea.count({ where: { organizationId, phase: { in: ['PHASE0_MOD', 'DOUBLE_CHECK'] } } })
  ]);
  return sponsors + ideas;
}
