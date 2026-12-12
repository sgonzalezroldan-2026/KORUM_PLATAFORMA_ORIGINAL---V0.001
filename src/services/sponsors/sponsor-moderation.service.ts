import type { z } from 'zod';
import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { notifySigners } from '@/core/jobs/notify';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { canStillReject } from '@/core/sponsors/sponsor-deadline-rules';
import { approveSponsorSchema, badgeExpiryFrom, needsDecision, rejectSponsorSchema, SponsorModerationError } from '@/core/sponsors/sponsor-moderation-rules';
import { inTransaction, QUEUED_TRANSACTION, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { findBlockingSuspension } from '@/repositories/entity-standing';
import { requireOwnedResource } from '@/repositories/ownership';
import { authorizeTenant, assertNotSuspended, recordAudit, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { RectificationNotAllowedError, rectifyInvoice } from '@/services/invoicing/invoice.service';
import { approveRefundInTx, RefundNotAllowedError } from '@/services/payments/payment-reversals';
import { acceptedTermsOf } from '@/services/legal/payment-acceptance';
import type { InvoicingContext } from '@/services/payments/sponsorship-events';
import { activateMatchingPool, depositEntityVat, MatchingPoolTakenError } from './sponsor-admission';
import { moveIdlePoolToBag } from './sponsor-money';
import { relocateSponsor } from './sponsor-reassignment.service';

/**
 * Moderación de comercios amigos desde el panel (Sprint 4.2b, `function moderateSponsor` del prototipo). Como las ideas: solo `DIRECTOR` o
 * `COSIGNER` de **esa** entidad, con el segundo factor en esta sesión; el Super-Admin no decide por la entidad. El comercio se pide siempre junto a
 * su entidad: uno de otra responde igual que uno inexistente y queda en la auditoría. Solo se modera un comercio **cobrado** (`paidAt`).
 *
 * Cada decisión se toma con la iniciativa bloqueada (la misma fila que bloquean los cobros, los contracargos y la liquidación), así que una
 * aprobación, un rechazo, un contracargo y una liquidación simultáneos se ordenan y ninguno ve un estado a medias.
 */

type Action = 'sponsor.approve' | 'sponsor.reject';

function parse<T extends z.ZodType>(schema: T, payload: unknown): z.infer<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new SponsorModerationError('INVALID_INPUT');
  return parsed.data;
}

async function authorizeSponsor(db: KorumPrismaClient, actor: SessionActor, organizationId: string, id: number, action: Action): Promise<string> {
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'Sponsor', targetId: String(id), metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: action } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action, targetType: 'Sponsor', targetId: id, allowSuperadmin: false });
  const owner = await db.sponsor.findUnique({ where: { id }, select: { organizationId: true, initiativeId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Sponsor', resourceId: id, resourceLabel: 'Comercio', ownerOrganizationId: owner?.organizationId ?? null });
  // Un comercio de una campaña suspendida no se admite (rechazarlo sí: solo le devuelve su dinero, decisión 101). La entidad entera ya la para `authorizeTenant`.
  await assertNotSuspended(db, actor, organizationId, { action, initiativeId: owner?.initiativeId ?? null, targetType: 'Sponsor', targetId: String(id) });
  return (actor as Extract<SessionActor, { kind: 'user' }>).userId;
}

/**
 * Bloquea la iniciativa del comercio y lo lee después: lo que se lea ya no puede cambiar hasta confirmar. El patrocinio de un colegio con ánimo de lucro no es de
 * ninguna campaña (Sprint 5.22b, decisión 244): se bloquea la iniciativa de apoyo de su cobro, la misma fila que bloquean su devolución y su contracargo.
 */
async function lockSponsor(tx: Db, id: number) {
  const reference = await tx.sponsor.findUniqueOrThrow({ where: { id }, select: { initiativeId: true, contribution: { select: { initiativeId: true } } } });
  const lockId = reference.initiativeId ?? reference.contribution?.initiativeId ?? null;
  if (lockId === null) throw new SponsorModerationError('WRONG_STATUS');
  await tx.initiative.update({ where: { id: lockId }, data: { updatedAt: new Date() } });
  const sponsor = await tx.sponsor.findUniqueOrThrow({
    where: { id },
    select: {
      id: true,
      organizationId: true,
      initiativeId: true,
      name: true,
      email: true,
      status: true,
      paidAt: true,
      amountCents: true,
      reassignedCents: true,
      mode: true,
      isMatchingPool: true,
      categoryLevel: true,
      logoFileId: true,
      decisionDeadlineAt: true,
      organization: { select: { legalForm: true } },
      contribution: { select: { id: true, initiativeId: true, status: true, locale: true, paycometOrder: true, totalChargedCents: true, createdAt: true } }
    }
  });
  // Si entre la lectura y el bloqueo el comercio pasó a otra iniciativa (reasignación, 4.2d), la fila bloqueada no es la suya: no se decide nada.
  if (sponsor.initiativeId !== reference.initiativeId || (sponsor.contribution?.initiativeId ?? null) !== (reference.contribution?.initiativeId ?? null)) throw new SponsorModerationError('WRONG_STATUS');
  return sponsor;
}

type LockedSponsor = Awaited<ReturnType<typeof lockSponsor>>;

function assertDecidable(sponsor: LockedSponsor): asserts sponsor is LockedSponsor & { contribution: NonNullable<LockedSponsor['contribution']> & { paycometOrder: string } } {
  if (!needsDecision(sponsor) || sponsor.contribution?.status !== 'COMPLETED' || !sponsor.contribution.paycometOrder) throw new SponsorModerationError('WRONG_STATUS');
  // Sin campaña (colegio con ánimo de lucro), su dinero tiene que estar ya en su bolsa y no puede ser una bolsa Matching 2x: no hay campaña que la use.
  if (sponsor.initiativeId === null && (sponsor.isMatchingPool || sponsor.reassignedCents < sponsor.amountCents)) throw new SponsorModerationError('WRONG_STATUS');
}

/**
 * Admite a un comercio pendiente dentro de la transacción de quien llama: la entidad al aprobarlo o, desde el Sprint 5.16c, la tarea diaria cuando la entidad no
 * decide en 14 días (decisión 78). Sale en el directorio durante 12 meses desde hoy y, si eligió la bolsa Matching 2x, la bolsa se activa en la iniciativa en la
 * misma transacción (heredado del Sprint 3.5, punto 1). La bolsa debe estar entera en el libro: si no cuadra, no se activa nada.
 *
 * Un comercio cuyo pago llegó con la campaña ya cerrada (Sprint 4.2f) tiene su dinero en su bolsa: al admitirlo se coloca en el acto con la regla de la
 * entidad (o espera en la bolsa con su plazo, y si vence, pasa al Fondo de actividades). Su bolsa Matching 2x nunca se activa en esa campaña.
 *
 * El IVA de la entidad que pagó el comercio (modo publicidad, Sprint 5.16a) pasa al Fondo de actividades de la entidad en la misma transacción.
 *
 * Si la campaña ya tiene otra bolsa Matching 2x, la entidad recibe `MATCHING_TAKEN` y decide; sin decisión (`tacit`), nunca quedan dos bolsas en la campaña: la suya
 * pasa entera a su bolsa de reasignación y se coloca con la regla de la entidad (auditoría financiera del 5.16c, H1).
 */
export async function admitPendingInTx(tx: Db, sponsorId: number, now: Date, options: { hmacSecret: string; tacit: boolean }) {
  const sponsor = await lockSponsor(tx, sponsorId);
  assertDecidable(sponsor);
  // La bolsa solo se activa si la campaña sigue recaudando: en una que ya no admite donaciones nadie la liberaría. Ahí se queda en `MATCHING_POOL`
  // y la reasigna la tarea de comercios al liquidarse o devolverse la campaña (heredado del 4.2b, punto 2).
  const late = sponsor.reassignedCents >= sponsor.amountCents;
  let activatePool = false;
  let idlePool = false;
  if (sponsor.isMatchingPool && !late && sponsor.initiativeId !== null) {
    try {
      activatePool = await activateMatchingPool(tx, { ...sponsor, initiativeId: sponsor.initiativeId }, options.tacit ? 'KEEP' : 'THROW');
    } catch (error) {
      if (error instanceof MatchingPoolTakenError) throw new SponsorModerationError('MATCHING_TAKEN');
      throw error;
    }
    // Sin activarse porque la campaña ya tiene la bolsa de otro: la suya no puede esperar a su lado (se liberaría en su lugar o quedaría parada).
    if (!activatePool) idlePool = (await tx.initiative.findUniqueOrThrow({ where: { id: sponsor.initiativeId }, select: { matchingPoolTotalCents: true } })).matchingPoolTotalCents > 0;
  }
  const expiresAt = badgeExpiryFrom(now);
  // Sin decisión, solo si su plazo sigue vencido: si al levantarse una suspensión se alargó entre la lectura y aquí, no se admite (auditoría financiera del 5.16c, H5).
  const { count } = await tx.sponsor.updateMany({
    where: { id: sponsor.id, status: 'PENDING', ...(options.tacit ? { decisionDeadlineAt: { lte: now } } : {}) },
    data: { status: 'APPROVED', expiresAt, admittedAt: now, admittedTacitly: options.tacit }
  });
  if (count !== 1) throw new SponsorModerationError('WRONG_STATUS');
  if (idlePool && sponsor.initiativeId !== null) {
    await moveIdlePoolToBag(
      tx,
      { id: sponsor.id, organizationId: sponsor.organizationId, amountCents: sponsor.amountCents, reassignedCents: sponsor.reassignedCents, isMatchingPool: true, contributionId: sponsor.contribution.id, paycometOrder: sponsor.contribution.paycometOrder, chargedAt: sponsor.contribution.createdAt },
      sponsor.initiativeId,
      now
    );
  }
  // En un colegio con ánimo de lucro el dinero va al Fondo y su bienvenida ya lo dice: sin un segundo aviso al comercio.
  const forProfit = isForProfitSchool(sponsor.organization.legalForm);
  const relocation = late || idlePool ? await relocateSponsor(tx, sponsor.id, now, forProfit ? { notice: 'NONE' } : {}) : null;
  await depositEntityVat(tx, sponsor.id, now);

  const order = sponsor.contribution.paycometOrder;
  // La versión de las condiciones que aceptó al pagar (Sprint 5.16b): va en su bienvenida, que es el email con su resumen.
  const terms = await acceptedTermsOf(tx, sponsor.contribution.id);
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `sponsor.welcome:${sponsor.id}`,
        templateKey: 'sponsor.welcome',
        locale: sponsor.contribution.locale,
        toAddress: sponsor.email,
        organizationId: sponsor.organizationId,
        payloadJson: {
          sponsorId: sponsor.id,
          level: sponsor.categoryLevel,
          matching: activatePool,
          expiresAt: expiresAt.toISOString(),
          order,
          sig: signCheckoutResult(options.hmacSecret, order),
          ...(options.tacit ? { tacit: true } : {}),
          // Lo de su bolsa entra en el Fondo de actividades de un colegio con ánimo de lucro (Sprint 5.22b): su resumen no habla de campañas.
          // Lo de una campaña de antes sigue en ella y, si no sale adelante, va al Fondo: tampoco habla de otros proyectos.
          ...(relocation?.kind === 'FUNDED' ? { fund: true } : forProfit ? { forProfit: true } : {}),
          ...(terms ? { termsVersion: terms.version } : {})
        }
      }
    ],
    skipDuplicates: true
  });
  // El patrocinio sin campaña siempre espera en la bolsa, pero no llega tarde a nada (decisión 244).
  return { sponsor, matching: activatePool, late: late && sponsor.initiativeId !== null };
}

/** Aprueba al comercio desde el panel: una persona firmante con segundo factor, mientras siga pendiente (también pasado su plazo, si la tarea aún no lo admitió). */
export async function approveSponsor(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, options: { hmacSecret: string }, now: Date = new Date()): Promise<{ matching: boolean }> {
  const { sponsorId } = parse(approveSponsorSchema, payload);
  const userId = await authorizeSponsor(db, actor, organizationId, sponsorId, 'sponsor.approve');
  return inTransaction(db, async (tx) => {
    const { sponsor, matching, late } = await admitPendingInTx(tx, sponsorId, now, { hmacSecret: options.hmacSecret, tacit: false });
    await recordAudit(tx, actor, { action: 'sponsor.approved', organizationId, targetType: 'Sponsor', targetId: String(sponsor.id), metadata: { matching, late, amountCents: sponsor.amountCents, by: userId } }, { required: true });
    return { matching };
  });
}

/**
 * Sin decisión en 14 días, el comercio queda admitido (decisión 78): lo hace la tarea diaria de comercios, sin actor. Quienes firman reciben el aviso con lo que les
 * queda por hacer (su factura). Con la entidad o la campaña suspendida no se admite: el plazo está parado (decisión 119). `false` si no tocaba.
 */
export async function admitTacitly(db: Db, sponsorId: number, options: { hmacSecret: string }, now: Date): Promise<boolean> {
  try {
    return await admitTacitlyInTx(db, sponsorId, options, now);
  } catch (error) {
    // Entre la lectura y el bloqueo, la entidad decidió, llegó un contracargo o se alargó el plazo: no tocaba (auditoría financiera del 5.16c, H5).
    if (error instanceof SponsorModerationError && error.reason === 'WRONG_STATUS') return false;
    throw error;
  }
}

function admitTacitlyInTx(db: Db, sponsorId: number, options: { hmacSecret: string }, now: Date): Promise<boolean> {
  return inTransaction(
    db,
    async (tx) => {
      const current = await tx.sponsor.findUnique({ where: { id: sponsorId }, select: { organizationId: true, initiativeId: true, status: true, paidAt: true, decisionDeadlineAt: true } });
      if (!current || current.status !== 'PENDING' || current.paidAt === null || current.decisionDeadlineAt === null || current.decisionDeadlineAt.getTime() > now.getTime()) return false;
      if (await findBlockingSuspension(tx, current.organizationId, current.initiativeId)) return false;
      const { sponsor, matching, late } = await admitPendingInTx(tx, sponsorId, now, { hmacSecret: options.hmacSecret, tacit: true });
      await notifySigners(tx, sponsor.organizationId, 'sponsor.tacitlyAdmitted', `sponsor:${sponsor.id}`, { sponsorId: sponsor.id, amountCents: sponsor.amountCents });
      await tx.auditLog.create({
        data: { actorType: 'SYSTEM', organizationId: sponsor.organizationId, action: 'sponsor.tacitly_admitted', targetType: 'Sponsor', targetId: String(sponsor.id), metadataJson: { matching, late, amountCents: sponsor.amountCents } }
      });
      return true;
    },
    QUEUED_TRANSACTION
  );
}

/**
 * Rechaza al comercio: se le devuelve el 100 % de lo cobrado (nivel, fee e IVA, reflejando el asiento del cobro) y se rectifica la factura del fee,
 * todo en una transacción. La devolución queda aprobada (`REFUND_PENDING`) y la ejecuta quien llama justo después, o la tarea `MASS_REFUND`. Sin el NIF
 * emisor o la razón social no se rechaza: una devolución sin su rectificativa dejaría una factura cobrada que ya no lo está.
 */
export async function rejectSponsor(
  db: KorumPrismaClient,
  actor: SessionActor,
  organizationId: string,
  payload: unknown,
  options: { hmacSecret: string; invoicing: InvoicingContext | undefined },
  now: Date = new Date()
): Promise<{ contributionId: number; retiredLogo: { bucket: string; objectKey: string } | null }> {
  const { sponsorId, reason } = parse(rejectSponsorSchema, payload);
  const userId = await authorizeSponsor(db, actor, organizationId, sponsorId, 'sponsor.reject');
  try {
    return await inTransaction(db, async (tx) => {
      const sponsor = await lockSponsor(tx, sponsorId);
      assertDecidable(sponsor);
      // Pasados sus 14 días el comercio ya está admitido aunque la tarea no haya pasado (decisión 78), salvo con el plazo parado por una suspensión (decisión 119).
      const suspension = await findBlockingSuspension(tx, sponsor.organizationId, sponsor.initiativeId);
      if (!canStillReject(sponsor.decisionDeadlineAt, now, suspension?.createdAt ?? null)) throw new SponsorModerationError('DEADLINE_PASSED');
      const invoice = await tx.invoice.findFirst({ where: { sponsorId: sponsor.id, invoiceType: 'F1', rectifications: { none: {} } }, select: { id: true } });
      if (invoice && !options.invoicing) throw new SponsorModerationError('INVOICING_UNAVAILABLE');

      await approveRefundInTx(tx, sponsor.contribution.id, { cause: 'SPONSOR_REJECTED', at: now });
      // Un comercio no admitido no se publica: si el centro ya había subido su logotipo, se retira (quien llama borra el objeto del almacén).
      // Sin distintivo: el año de conservación de su contacto empieza hoy (tabla de plazos §3.8; auditoría de seguridad del 5.16c, 7).
      await tx.sponsor.update({ where: { id: sponsor.id }, data: { status: 'REJECTED', logoFileId: null, expiresAt: now } });
      const retiredLogo = sponsor.logoFileId ? await tx.fileAsset.update({ where: { id: sponsor.logoFileId }, data: { deletedAt: now }, select: { bucket: true, objectKey: true } }) : null;
      if (invoice && options.invoicing) {
        await rectifyInvoice(
          tx,
          { invoiceId: invoice.id, issuerTaxId: options.invoicing.issuerTaxId, issuerName: options.invoicing.issuerName, keyring: options.invoicing.keyring, concept: 'Anulación del servicio de gestión: la entidad no ha admitido el patrocinio' },
          now
        );
      }
      const order = sponsor.contribution.paycometOrder;
      await tx.outboxMessage.createMany({
        data: [
          {
            idempotencyKey: `sponsor.rejected:${sponsor.id}`,
            templateKey: 'sponsor.rejected',
            locale: sponsor.contribution.locale,
            toAddress: sponsor.email,
            organizationId,
            // Con fecha propia: sin ella, la bandeja daba el enlace por caducado a la hora (auditoría financiera del 5.16b, H1).
            payloadJson: { sponsorId: sponsor.id, reason, refundCents: sponsor.contribution.totalChargedCents, rectified: invoice !== null, order, sig: signCheckoutResult(options.hmacSecret, order), expiresAt: new Date(now.getTime() + 30 * 86_400_000).toISOString() }
          }
        ],
        skipDuplicates: true
      });
      // El motivo no se guarda en la auditoría (es texto libre y la auditoría no se borra nunca): solo su longitud.
      await recordAudit(
        tx,
        actor,
        { action: 'sponsor.rejected', organizationId, targetType: 'Sponsor', targetId: String(sponsor.id), metadata: { refundCents: sponsor.contribution.totalChargedCents, rectified: invoice !== null, reasonLength: reason.length, by: userId } },
        { required: true }
      );
      return { contributionId: sponsor.contribution.id, retiredLogo };
    }, QUEUED_TRANSACTION);
  } catch (error) {
    if (error instanceof RefundNotAllowedError) throw new SponsorModerationError('ALREADY_SETTLED');
    // Cambió el NIF emisor desde la factura del fee: la rectificativa la tiene que emitir el mismo obligado, así que se resuelve a mano (soporte).
    if (error instanceof RectificationNotAllowedError) throw new SponsorModerationError('INVOICING_UNAVAILABLE');
    throw error;
  }
}
