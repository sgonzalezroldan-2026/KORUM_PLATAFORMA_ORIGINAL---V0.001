import { NO_DEBT_COLLECTED } from '@/core/finance/entity-debt-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { payoutApprovalLines } from '@/core/finance/payment-journals';
import type { Keyring } from '@/core/security/crypto';
import type { SignatureReasonKey } from '@/core/security/device-quorum.service';
import { computeSignatureHash, ideaTargetDigest, payoutDigestFor } from '@/core/security/signature-hash';
import { fiscalAddressOf } from '@/core/onboarding/fiscal-address';
import { deadlineConsolidation } from '@/core/tax/donation-consolidation';
import { consolidateCampaignDonations } from '@/services/tax/donation-consolidation.service';
import { sealInvoiceRecipientTaxId } from '@/core/tax/tax-id-vault';
import { computeVerifactuHash, recordOfInvoice } from '@/core/tax/verifactu/huella';
import type { DoubleCheckTargetType, MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { DEMO_COMPANY } from './legal-texts';
import { SEED_ACTOR, signerUserId } from './seed-base';
import type { SeedSecrets } from './seed-funding';
import type { KorumSeedData } from './seed-types';

/** Lo que la semilla da por ocurrido nunca queda después de su «hoy» (Sprint 5.7: con fechas relativas, una firma futura se vería en el panel). */
const notAfter = (date: Date, seedNow: Date): Date => (date.getTime() > seedNow.getTime() ? new Date(seedNow) : date);

/**
 * Gobierno de la semilla: liquidaciones con doble firma, facturas, buzón de ideas con su auditoría y soporte.
 * Mismos principios que `seed-funding`: idempotente y sin datos personales reales.
 */

const DAY_MS = 86_400_000;

interface SignatureInput {
  organizationId: string;
  targetType: DoubleCheckTargetType;
  targetId: number;
  targetDigest: string;
  role: Extract<MemberRole, 'DIRECTOR' | 'COSIGNER'>;
  signedAt: Date;
}

async function sign(db: KorumPrismaClient, secrets: SeedSecrets, input: SignatureInput): Promise<void> {
  const userId = signerUserId(input.organizationId, input.role);
  const membership = await db.organizationMember.findUniqueOrThrow({ where: { userId_organizationId_role: { userId, organizationId: input.organizationId, role: input.role } }, select: { id: true } });
  const hash = computeSignatureHash(secrets.hmacSecret, { organizationId: input.organizationId, targetType: input.targetType, targetId: input.targetId, targetDigest: input.targetDigest, signerUserId: userId, signerRole: input.role, membershipId: membership.id, signedAt: input.signedAt, otpVerifiedAt: input.signedAt });
  await db.doubleCheckSignature.createMany({
    data: [
      {
        organizationId: input.organizationId,
        targetType: input.targetType,
        ...(input.targetType === 'ESCROW_PAYOUT' ? { payoutId: input.targetId } : { ideaId: input.targetId }),
        signerUserId: userId,
        signerRole: input.role,
        targetDigest: input.targetDigest,
        membershipId: membership.id,
        signatureHash: hash,
        otpVerifiedAt: input.signedAt,
        signedAt: input.signedAt
      }
    ],
    skipDuplicates: true
  });
}

/**
 * Campañas con presupuesto conseguidas (Sprint 5.22a, decisión 28): se consolidan como al cerrarlas la aplicación (cerradas antes por la entidad, en ese
 * momento; si no, en su fecha de cierre) y sus donaciones pasan al ejercicio de ese día. Idempotente: una campaña ya consolidada no se toca.
 */
export async function seedConsolidations(db: KorumPrismaClient, seedNow: Date): Promise<void> {
  const reached = await db.initiative.findMany({ where: { format: 'BUDGET', status: { in: ['GOAL_REACHED', 'CLOSED'] }, consolidatedAt: null }, select: { id: true, closesAt: true, closedEarlyAt: true } });
  for (const initiative of reached) await consolidateCampaignDonations(db, initiative.id, initiative.closedEarlyAt ?? deadlineConsolidation(initiative.closesAt, seedNow));
}

/**
 * Liquidaciones de las campañas que alcanzaron la meta: la cerrada (ejecutada) y la que espera la 2ª firma. El destino es la
 * ENTIDAD (su titular legal y su cuenta en Paycomet): desde el Sprint 5.19 el dinero se entrega solo a ella (decisión 36) y el importe neto
 * incluye la contingencia, que es de la entidad. Cada una lleva quién la pidió y su confirmación del destino del dinero. El justificante opcional
 * (PROVIDER_INVOICE) no se adjunta en la semilla (no sube ficheros al almacén): en la que espera la 2ª firma, la entidad la adjunta desde
 * Liquidaciones (Sprint 4.4a) antes de que pueda firmar la segunda persona, y las firmas se vuelven a pedir.
 */
export async function seedPayouts(db: KorumPrismaClient, seed: KorumSeedData, secrets: SeedSecrets, seedNow: Date): Promise<Map<number, number>> {
  const payoutIds = new Map<number, number>();
  for (const initiative of seed.initiatives.filter((candidate) => candidate.status === 'GOAL_REACHED' || candidate.status === 'CLOSED')) {
    const org = seed.schools.find((candidate) => candidate.id === initiative.organizationId);
    if (!org) throw new Error(`La semilla no define la entidad ${initiative.organizationId} de la iniciativa ${initiative.id}`);
    const gatewayInGoal = initiative.absorbsGatewayCostByKorum ? 0 : initiative.gatewayFeeCents;
    const korumFee = initiative.bracketFeeCents + initiative.maintFeeCents;
    const netPaid = initiative.raisedCents - korumFee - gatewayInGoal;
    const closed = initiative.status === 'CLOSED';
    const closesAt = new Date(initiative.closesAt);

    const payout = await db.escrowPayout.upsert({
      where: { initiativeId: initiative.id },
      create: {
        organizationId: initiative.organizationId,
        initiativeId: initiative.id,
        destinationType: 'ORGANIZATION',
        beneficiaryName: org.legalName,
        netPaidCents: netPaid,
        korumFeeSettledCents: korumFee,
        // La pidió Dirección, que confirmó con su casilla el destino del dinero (Sprint 5.19, decisión 149): sin eso no se firma ni se aprueba.
        requestedById: signerUserId(initiative.organizationId, 'DIRECTOR'),
        purposeConfirmedAt: notAfter(new Date(closesAt.getTime() + DAY_MS), seedNow),
        // Una liquidación enviada recorre después sus estados, como una real (`settleSeedPayout`): solo aprobada admite sus envíos.
        status: 'PENDING_DOUBLE_CHECK',
        createdAt: notAfter(new Date(closesAt.getTime() + DAY_MS), seedNow)
      },
      update: {}
    });
    payoutIds.set(initiative.id, payout.id);

    const { paycometSplitId } = await db.organization.findUniqueOrThrow({ where: { id: initiative.organizationId }, select: { paycometSplitId: true } });
    const target = { organizationId: initiative.organizationId, targetType: 'ESCROW_PAYOUT' as const, targetId: payout.id, targetDigest: payoutDigestFor(secrets.hmacSecret, { ...payout, providerInvoiceFile: null }, paycometSplitId) };
    await sign(db, secrets, { ...target, role: 'DIRECTOR', signedAt: notAfter(new Date(closesAt.getTime() + DAY_MS + 9 * 3_600_000), seedNow) });
    if (closed) await sign(db, secrets, { ...target, role: 'COSIGNER', signedAt: notAfter(new Date(closesAt.getTime() + DAY_MS + 12 * 3_600_000), seedNow) });

    if (closed) {
      const approvedAt = notAfter(new Date(closesAt.getTime() + DAY_MS + 12 * 3_600_000), seedNow);
      const executedAt = notAfter(new Date(closesAt.getTime() + 2 * DAY_MS), seedNow);
      const transferId = `SEED-TRF-${initiative.id}`;
      await settleSeedPayout(db, { payoutId: payout.id, initiativeId: initiative.id, netPaidCents: netPaid, destinationSplitId: paycometSplitId, approvedAt, executedAt, transferId });
      const scope = { organizationId: initiative.organizationId, initiativeId: initiative.id };
      // Los mismos apuntes que una liquidación real: la comisión, el mantenimiento y la línea de la pasarela, cada uno con su base y su cuota de IVA (Sprint 5.20a).
      const approval = payoutApprovalLines(scope, { raisedCents: initiative.raisedCents, netPaidCents: netPaid, bracketFeeCents: initiative.bracketFeeCents, maintFeeCents: initiative.maintFeeCents, gatewayInGoalCents: gatewayInGoal, entityChargeDeductedCents: 0, debtCollected: NO_DEBT_COLLECTED });
      await postJournal(db, {
        ...scope,
        payoutId: payout.id,
        idempotencyKey: `seed:payout-${initiative.id}:approval`,
        kind: 'PAYOUT_APPROVAL',
        description: `Liquidación aprobada con doble firma: ${initiative.title}`,
        occurredAt: approvedAt,
        createdById: SEED_ACTOR,
        lines: approval
      });
      await postJournal(db, {
        ...scope,
        payoutId: payout.id,
        idempotencyKey: `seed:payout-${initiative.id}:split`,
        kind: 'SPLIT_PAYOUT_ORGANIZATION',
        description: `Transferencia a la entidad ${org.legalName}`,
        occurredAt: executedAt,
        paycometReference: transferId,
        createdById: SEED_ACTOR,
        lines: [
          { account: 'ORG_PAYABLE', direction: 'DEBIT', amountCents: netPaid, organizationId: scope.organizationId },
          { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: netPaid, organizationId: scope.organizationId }
        ]
      });
    }
  }
  return payoutIds;
}

/**
 * Lleva una liquidación sembrada hasta «enviada» por los mismos pasos que una real (Sprint 5.8b): aprobada, con sus envíos cobro a cobro (del cobro más
 * antiguo al más reciente, hasta el importe neto, como `planPayoutSplits`), enviándose y enviada. Antes se creaba ya enviada, sin fecha de aprobación ni
 * envíos, y su expediente no podía contrastar lo enviado con el libro mayor. Se puede repetir: sigue desde el estado en que esté. Una base sembrada antes
 * de este cambio conserva su liquidación sin envíos (una ya enviada no admite ninguno): se renueva con `npm run db:reset`.
 */
async function settleSeedPayout(
  db: KorumPrismaClient,
  input: { payoutId: number; initiativeId: number; netPaidCents: number; destinationSplitId: string | null; approvedAt: Date; executedAt: Date; transferId: string }
): Promise<void> {
  // La campaña se cierra al enviarse su liquidación (como en `closeInitiativeAfterPayout`): su ficha lleva esa fecha. Una campaña con presupuesto queda contada para la
  // medalla en su curso (Sprint 5.18a): los contadores de la semilla ya la incluyen, así que no vuelve a sumar.
  await db.initiative.updateMany({ where: { id: input.initiativeId, closedAt: null }, data: { closedAt: input.executedAt } });
  const closed = await db.initiative.findUniqueOrThrow({ where: { id: input.initiativeId }, select: { format: true, academicYear: true, closedAt: true } });
  if (closed.format === 'BUDGET') await db.initiative.updateMany({ where: { id: input.initiativeId, medalCountedAt: null }, data: { medalCountedAt: closed.closedAt ?? input.executedAt, medalCountedPeriod: closed.academicYear } });
  const statusOf = async () => (await db.escrowPayout.findUniqueOrThrow({ where: { id: input.payoutId }, select: { status: true } })).status;
  if ((await statusOf()) === 'EXECUTED') return;
  if ((await statusOf()) === 'PENDING_DOUBLE_CHECK') {
    await db.escrowPayout.update({ where: { id: input.payoutId }, data: { status: 'APPROVED', approvedAt: input.approvedAt, destinationSplitId: input.destinationSplitId } });
  }
  if ((await db.escrowPayoutSplit.count({ where: { payoutId: input.payoutId } })) === 0) {
    const charges = await db.contribution.findMany({
      where: { initiativeId: input.initiativeId, status: 'COMPLETED', totalChargedCents: { gt: 0 } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, totalChargedCents: true }
    });
    const splits: Array<{ contributionId: number; amountCents: number }> = [];
    let missing = input.netPaidCents;
    for (const charge of charges) {
      if (missing === 0) break;
      const amountCents = Math.min(charge.totalChargedCents, missing);
      splits.push({ contributionId: charge.id, amountCents });
      missing -= amountCents;
    }
    if (missing > 0) throw new Error(`La semilla no tiene cobros suficientes para repartir la liquidación de la iniciativa ${input.initiativeId} (faltan ${missing} céntimos)`);
    await db.escrowPayoutSplit.createMany({ data: splits.map((split) => ({ payoutId: input.payoutId, ...split, status: 'DONE' as const, sentAt: input.executedAt, executedAt: input.executedAt, createdAt: input.approvedAt })) });
  }
  if ((await statusOf()) === 'APPROVED') await db.escrowPayout.update({ where: { id: input.payoutId }, data: { status: 'PROCESSING' } });
  await db.escrowPayout.update({ where: { id: input.payoutId }, data: { status: 'EXECUTED', executedAt: input.executedAt, paycometTransferId: input.transferId } });
}

/**
 * Facturas de KORUM tal como vienen en la semilla. Son documentos: el IVA de los patrocinios sí se asienta en el libro (ver
 * `seed-funding`), pero el de la comisión por tramos (p. ej. DEMO-2025-0014, 40,32 €) no, hasta que la asesoría fiscal lo decida.
 * Llevan los datos de la empresa de demostración como emisor y el domicilio del destinatario (el fiscal de la entidad o el del comercio), y su huella sale
 * de sus datos, encadenada a la última factura de la base, como una real (Sprint 5.23, N51). Nunca se enviaron a la AEAT: quedan «sin enviar», sin entorno ni QR.
 */
export async function seedInvoices(db: KorumPrismaClient, seed: KorumSeedData, payoutIds: Map<number, number>, keyring: Keyring): Promise<void> {
  const payouts = await db.escrowPayout.findMany({ where: { id: { in: [...payoutIds.values()] } }, select: { id: true, organizationId: true, korumFeeSettledCents: true } });
  const organizations = await db.organization.findMany({
    where: { id: { in: [...new Set(seed.invoices.map((invoice) => invoice.organizationId))] } },
    select: { id: true, fiscalAddress: true, postalCode: true, city: true, province: true }
  });
  for (const invoice of [...seed.invoices].sort((a, b) => a.issuedAt.localeCompare(b.issuedAt))) {
    // Ya sembrada: una factura emitida no se retoca (la guarda de la base lo impide).
    if (await db.invoice.findUnique({ where: { invoiceNumber: invoice.invoiceNumber }, select: { id: true } })) continue;
    const sponsor = seed.sponsors.find((candidate) => candidate.cif === invoice.recipientTaxId && candidate.organizationId === invoice.organizationId);
    const payout = payouts.find((candidate) => candidate.organizationId === invoice.organizationId && candidate.korumFeeSettledCents === invoice.baseAmountCents);
    const organization = organizations.find((candidate) => candidate.id === invoice.organizationId);
    const recipientAddress = sponsor ? (invoice.recipientAddress ?? null) : organization ? fiscalAddressOf(organization) : null;
    const previous = await db.invoice.findFirst({ orderBy: { id: 'desc' }, select: { verifactuHash: true } });
    const issuedAt = new Date(invoice.issuedAt);
    const prevVerifactuHash = previous?.verifactuHash ?? null;
    await db.invoice.create({
      data: {
        invoiceNumber: invoice.invoiceNumber,
        // Serie propia de demostración: nunca coincide con la numeración real (`FAC-AAAA-NNNN`), ni en una base donde ya se hayan emitido facturas.
        series: 'DEMO',
        organizationId: invoice.organizationId,
        sponsorId: sponsor?.id ?? null,
        payoutId: sponsor ? null : (payout?.id ?? null),
        issuerTaxId: DEMO_COMPANY.taxId,
        issuerName: DEMO_COMPANY.legalName,
        issuerAddress: DEMO_COMPANY.address,
        recipientName: invoice.recipientName,
        recipientAddress,
        ...sealInvoiceRecipientTaxId(keyring, invoice.invoiceNumber, invoice.recipientTaxId),
        concept: invoice.concept,
        baseAmountCents: invoice.baseAmountCents,
        taxRateBps: invoice.taxRateBps,
        taxAmountCents: invoice.taxAmountCents,
        totalAmountCents: invoice.totalAmountCents,
        prevVerifactuHash,
        verifactuHash: computeVerifactuHash(recordOfInvoice({ invoiceNumber: invoice.invoiceNumber, taxAmountCents: invoice.taxAmountCents, totalAmountCents: invoice.totalAmountCents, prevVerifactuHash, issuedAt }, DEMO_COMPANY.taxId)),
        verifactuStatus: 'NOT_SUBMITTED',
        issuedAt,
        // Una sola línea, como las facturas anteriores al Sprint 5.20b: la gestión del comercio o lo retenido en la liquidación.
        lines: { create: [{ position: 1, kind: sponsor ? 'SPONSOR_FEE' : 'BRACKET_FEE', baseAmountCents: invoice.baseAmountCents, taxRateBps: invoice.taxRateBps, taxAmountCents: invoice.taxAmountCents, totalAmountCents: invoice.totalAmountCents }] }
      }
    });
  }
  for (const ticket of seed.supportTickets) {
    await db.supportTicket.upsert({
      where: { ticketCode: ticket.ticketCode },
      create: { ...ticket, organizationId: ticket.organizationId ?? null, createdAt: new Date(ticket.createdAt), ...(ticket.status === 'RESOLVED' ? { resolvedAt: new Date(ticket.createdAt) } : {}) },
      update: {}
    });
  }
}

/** La semilla describe el motivo con texto del prototipo; en la base se guarda su clave de traducción, igual que en una firma real. */
function seedReasonKey(entry: { status: string; accountOrder: number }): SignatureReasonKey {
  if (entry.status === 'SUSPICIOUS') return entry.accountOrder > 2 ? 'ideas.audit.tooManyAccounts' : 'ideas.audit.ipBurst';
  return entry.accountOrder === 1 ? 'ideas.audit.firstAccount' : 'ideas.audit.secondAccount';
}

/** Buzón de ideas: cada idea con su auditoría de firmas, su chat anónimo y, la que espera doble firma, la 1ª firma. */
export async function seedIdeas(db: KorumPrismaClient, seed: KorumSeedData, secrets: SeedSecrets, seedNow: Date): Promise<void> {
  for (const idea of seed.ideas) {
    const expiresAt = new Date(idea.expiresAt);
    const createdAt = new Date(expiresAt.getTime() - 45 * DAY_MS);
    await db.idea.upsert({
      where: { id: idea.id },
      create: {
        id: idea.id,
        organizationId: idea.organizationId,
        alias: idea.alias,
        authorCanonicalEmail: idea.authorCanonicalEmail,
        title: idea.title,
        category: idea.category,
        description: idea.description,
        phase: idea.phase,
        votes: idea.votes,
        verifiedVotes: idea.verifiedVotes,
        suspiciousVotes: idea.suspiciousVotes,
        expiresAt,
        createdAt
      },
      update: {}
    });
    await db.ideaSignatureAudit.createMany({
      data: idea.auditLog.map((entry, index) => ({
        ideaId: idea.id,
        canonicalEmail: entry.canonicalEmail,
        accountOrder: entry.accountOrder,
        status: entry.status,
        reason: seedReasonKey(entry),
        createdAt: notAfter(new Date(createdAt.getTime() + (index + 1) * DAY_MS), seedNow)
      })),
      skipDuplicates: true
    });
    if ((await db.ideaMessage.count({ where: { ideaId: idea.id } })) === 0) {
      await db.ideaMessage.createMany({
        data: idea.messages.map((message, index) => ({
          ideaId: idea.id,
          senderRole: message.senderRole,
          senderLabel: message.senderLabel,
          body: message.body,
          createdAt: notAfter(message.createdAt ? new Date(message.createdAt) : new Date(createdAt.getTime() + (index + 1) * 3_600_000), seedNow)
        }))
      });
    }
    if (idea.phase === 'DOUBLE_CHECK') {
      await sign(db, secrets, { organizationId: idea.organizationId, targetType: 'IDEA_APPROVAL', targetId: idea.id, targetDigest: ideaTargetDigest(secrets.hmacSecret, { organizationId: idea.organizationId, title: idea.title, category: idea.category, description: idea.description }), role: 'DIRECTOR', signedAt: notAfter(new Date(expiresAt.getTime() - 10 * DAY_MS), seedNow) });
    }
  }
}
