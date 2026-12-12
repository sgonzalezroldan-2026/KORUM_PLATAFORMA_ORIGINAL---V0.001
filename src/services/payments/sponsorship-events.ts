import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { confirmedAfterClose, paymentsCloseAt } from '@/core/checkout/payment-cutoff';
import { postJournal } from '@/core/finance/ledger.service';
import { bpsOf } from '@/core/finance/money';
import { gatewayFeeLines, sponsorshipPayinLines } from '@/core/finance/payment-journals';
import { notifySigners } from '@/core/jobs/notify';
import { acceptedTermsOf } from '@/services/legal/payment-acceptance';
import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { decisionDeadlineFrom } from '@/core/sponsors/sponsor-deadline-rules';
import { formatCents } from '@/core/finance/money';
import { SPONSOR_FEE_VAT_BPS, sponsorLevelOf, sponsorshipExpiry } from '@/core/sponsors/sponsorship-rules';
import type { Db } from '@/lib/db';
import { relocateSponsor } from '@/services/sponsors/sponsor-reassignment.service';
import { activateMatchingPool, ADMITTED_SPONSOR_STATUSES, depositEntityVat, refreshSponsorCategory } from '@/services/sponsors/sponsor-admission';
import { markGoalReached } from './goal-reached';
import { isSettled, PaymentReconciliationError, type ContributionRow } from './payment-reversals';
import { issueFeeInvoice, type InvoicingContext, type SponsorRow } from './sponsor-fee-invoice';
import { completeRenewalInTx } from './sponsor-renewal-events';

/**
 * Efecto del cobro confirmado de un patrocinio (Sprint 3.5, QA-F05), dentro de la transacción del webhook. El 100 % del nivel suma íntegro a
 * la iniciativa (o queda en la bolsa *Matching 2x* hasta que el centro apruebe al comercio), el fee y su IVA van a KORUM y se emite la factura
 * del fee. El patrocinio sigue `PENDING` hasta que el centro lo aprueba (moderación, Sprint 4.2): esa decisión no es de este flujo.
 *
 * Un cobro que llega con la campaña ya cerrada (o iniciado tras su fecha límite) ya no se devuelve (decisión del promotor del 2026-11-10, Sprint 4.2f):
 * entra en la bolsa del comercio sin sumar a esa campaña, se factura su fee y espera a la moderación. Si la entidad lo admite, se coloca con su regla
 * (o acaba en el Fondo de actividades); si no lo admite, se le devuelve el 100 % con su rectificativa, como a cualquier comercio no admitido. Desde el
 * Sprint 5.16c la entidad tiene 14 días desde el cobro y, si calla, el comercio queda admitido (decisión 78).
 *
 * Dos modos desde el Sprint 5.16a (decisión 23): un comercio que **dona** y la **ampliación** de un comercio ya admitido en publicidad (decisión 25) quedan
 * admitidos al cobrarse, sin moderación (su dinero no se devuelve: es firme desde el pago); el resto, en publicidad, espera la moderación como siempre. En
 * publicidad, el IVA de la entidad espera en su cuenta (`SPONSOR_ENTITY_VAT`) y pasa al Fondo de actividades de la entidad al admitirse.
 *
 * El patrocinio de un colegio con ánimo de lucro sin campaña (Sprint 5.22b, decisión 244; `Sponsor.initiativeId` vacío) sigue el camino del cobro tardío: su
 * dinero va a la bolsa del comercio y no suma a la iniciativa de apoyo de su cobro; espera la moderación (o, si es una ampliación, se admite al cobrarse) y, al
 * admitirse, `relocateSponsor` lo lleva entero al Fondo de actividades de la entidad.
 */

export type { InvoicingContext } from './sponsor-fee-invoice';

export async function completeSponsorshipInTx(
  tx: Db,
  contribution: ContributionRow,
  notification: { order: string; authCode: string | null },
  occurredAt: Date,
  invoicing: InvoicingContext | undefined,
  documentsSecret?: string
): Promise<void> {
  const { order } = notification;
  if (!contribution.sponsorId) throw new PaymentReconciliationError(`Cobro ${order} de patrocinio sin comercio asociado.`);
  const sponsor = await tx.sponsor.findUniqueOrThrow({ where: { id: contribution.sponsorId } });
  const feeCents = sponsor.feeGeneratedCents;
  const vatCents = bpsOf(feeCents, SPONSOR_FEE_VAT_BPS);
  if (contribution.amountCents + sponsor.entityVatCents + feeCents + vatCents !== contribution.totalChargedCents || contribution.amountCents !== sponsor.amountCents) {
    throw new PaymentReconciliationError(`Cobro ${order}: el total no cuadra con el nivel, el IVA de la entidad, la gestión y su IVA.`);
  }

  // Dos notificaciones distintas del mismo pedido no pueden acreditarlo dos veces.
  const { count } = await tx.contribution.updateMany({
    where: { id: contribution.id, status: { in: ['PENDING', 'FAILED'] } },
    data: { status: 'COMPLETED', paycometAuthCode: notification.authCode, fiscalYear: spanishFiscalYear(occurredAt) }
  });
  if (count === 0) return;

  // Un patrocinio **iniciado** a menos de 20 minutos del cierre (decisión 79) no cuenta aunque la campaña siga `FUNDRAISING` (la tarea de vencimiento corre una vez al
  // día), ni uno que el banco confirma con la campaña ya cerrada, por su fecha o por la entidad (decisión 68, Sprint 5.17b): va a la bolsa del comercio, como un cobro
  // tardío (Regla 02 §5), sin sumar a una campaña cerrada. La iniciativa ya está bloqueada por quien llama: su estado no cambia hasta confirmar.
  const origin = contribution.initiative;
  const startedAfterDeadline = origin.status === 'FUNDRAISING' && contribution.createdAt >= paymentsCloseAt(origin.closesAt);
  const afterClose = confirmedAfterClose(origin, occurredAt);
  // Con la bonificación del Auto-Impulso aplicada al cerrar (Sprint 5.21, decisión 239), la campaña ya no recibe dinero: va a la bolsa del comercio como un cobro tardío.
  const accepting = !startedAfterDeadline && !afterClose && (origin.status === 'FUNDRAISING' || (origin.status === 'GOAL_REACHED' && origin.selfBoostCents === 0 && !isSettled(origin.payout?.status)));
  // Sin campaña (colegio con ánimo de lucro, decisión 244), siempre a la bolsa del comercio: la iniciativa del cobro solo es la de apoyo.
  const entityLevel = sponsor.initiativeId === null && sponsor.renewedFromId === null;
  const late = sponsor.renewedFromId === null && (!accepting || entityLevel);
  // Una ampliación solo vale si su año sigue admitido y vigente; si no, este pago es un patrocinio nuevo que la entidad modera.
  const year = sponsor.amplifiesId === null ? null : await tx.sponsor.findUnique({ where: { id: sponsor.amplifiesId }, select: { id: true, status: true, expiresAt: true, paidAt: true, email: true } });
  const amplifies = year !== null && (ADMITTED_SPONSOR_STATUSES as readonly string[]).includes(year.status) && year.paidAt !== null && year.expiresAt > occurredAt;
  if (sponsor.amplifiesId !== null && !amplifies) {
    // Su categoría y su etiqueta eran las de la suma del año: vuelve a las de su propio pago (auditoría financiera del 5.16a, H3).
    const { sponsorTiersCents } = await tx.organization.findUniqueOrThrow({ where: { id: sponsor.organizationId }, select: { sponsorTiersCents: true } });
    const { level, rank } = sponsorLevelOf(sponsor.amountCents, sponsorTiersCents);
    const tierLabel = `Patrocinio íntegro ${formatCents(sponsor.amountCents, 'es')} (+${formatCents(sponsor.feeGeneratedCents, 'es')} gestión)`;
    await tx.sponsor.update({ where: { id: sponsor.id }, data: { amplifiesId: null, categoryLevel: level, tierRank: rank, tierLabel } });
    Object.assign(sponsor, { amplifiesId: null, categoryLevel: level, tierRank: rank, tierLabel });
  }
  const admitted = sponsor.renewedFromId === null && (sponsor.mode === 'DONATION' || amplifies);
  // Quien se admite al cobrarse no pasa por la moderación, que es la que impide una segunda bolsa Matching 2x en la campaña: si ya hay otra (la reserva de
  // 30 minutos caducó mientras pagaba), su dinero suma directo a la hucha (auditoría financiera del 5.16a, H2).
  if (admitted && !late && sponsor.isMatchingPool && (await matchingPoolHeldByOther(tx, contribution.initiativeId, sponsor.id))) {
    await tx.sponsor.update({ where: { id: sponsor.id }, data: { isMatchingPool: false } });
    sponsor.isMatchingPool = false;
  }

  const scope = { organizationId: contribution.organizationId, initiativeId: contribution.initiativeId };
  const common = { ...scope, contributionId: contribution.id, paycometReference: order, occurredAt, createdById: 'webhook' };
  await postJournal(tx, {
    ...common,
    idempotencyKey: `payment:payin:${order}`,
    kind: 'PAYIN_SPONSOR',
    description: `Cobro ${order}`,
    lines: sponsorshipPayinLines(scope, {
      sponsorId: sponsor.id,
      amountCents: contribution.amountCents,
      entityVatCents: sponsor.entityVatCents,
      feeCents,
      vatCents,
      totalChargedCents: contribution.totalChargedCents,
      toMatchingPool: sponsor.isMatchingPool,
      toCreditPool: sponsor.renewedFromId !== null || late
    })
  });
  // El coste de PAYCOMET de la entidad del cobro: el suyo propio, si lo tiene, o el global (Sprint 5.20a2, decisión 172).
  const gateway = await loadGatewayRates(tx, contribution.organizationId);
  const gatewayFeeCents = bpsOf(contribution.totalChargedCents, gateway.pctBps) + gateway.fixedCents;
  if (gatewayFeeCents > 0) {
    await postJournal(tx, { ...common, idempotencyKey: `payment:gateway:${order}`, kind: 'GATEWAY_FEE', description: `Comisión de Paycomet de ${order}`, lines: gatewayFeeLines(contribution.organizationId, gatewayFeeCents) });
  }
  if (sponsor.renewedFromId !== null) {
    await completeRenewalInTx(tx, { ...sponsor, renewedFromId: sponsor.renewedFromId }, contribution, order, occurredAt, invoicing, documentsSecret);
    return;
  }
  if (late) {
    if (admitted) {
      await completeLateAdmittedInTx(tx, sponsor, contribution, order, occurredAt, invoicing, documentsSecret, year);
      return;
    }
    await completeLateSponsorshipInTx(tx, sponsor, contribution, order, occurredAt, invoicing, entityLevel);
    return;
  }
  // Un comercio que dona tiene 12 meses de agradecimiento desde el pago; una ampliación vence con su año.
  const expiresAt = amplifies && year ? year.expiresAt : sponsorshipExpiry(occurredAt);
  // En publicidad, la entidad tiene 14 días desde el cobro para decidir; si calla, queda admitido (Sprint 5.16c, decisión 78).
  const deadline = admitted ? null : decisionDeadlineFrom(occurredAt);
  await tx.sponsor.update({ where: { id: sponsor.id }, data: { paidAt: occurredAt, expiresAt, ...(admitted ? { status: 'APPROVED' as const, admittedAt: occurredAt } : { decisionDeadlineAt: deadline }) } });

  // Lo que va a la bolsa Matching 2x no suma a lo recaudado hasta que una donación lo libere, pero el comercio sí cuenta como una aportación más (💛).
  const initiative = await tx.initiative.update({
    where: { id: contribution.initiativeId },
    data: { raisedCents: { increment: sponsor.isMatchingPool ? 0 : contribution.amountCents }, totalContributions: { increment: 1 } },
    select: { status: true, goalCents: true, firstPayinAt: true, raisedCents: true }
  });
  if (!initiative.firstPayinAt) await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { firstPayinAt: occurredAt } });

  if (initiative.status === 'FUNDRAISING' && !sponsor.isMatchingPool && initiative.raisedCents >= initiative.goalCents) {
    await markGoalReached(tx, contribution.organizationId, contribution.initiativeId, occurredAt);
  }

  // Sin el NIF emisor se deshace todo y se reintenta: no se asienta un fee que no se pueda facturar.
  await issueFeeInvoice(tx, sponsor, order, occurredAt, invoicing, false);
  if (admitted) {
    // La bolsa Matching 2x se activa al momento (en donación, anónima). Si la campaña ya tiene otra, la suya espera como en una campaña cerrada.
    const matching = sponsor.isMatchingPool ? await activateMatchingPool(tx, { ...sponsor, initiativeId: contribution.initiativeId }, 'KEEP') : false;
    await admitOnPaymentInTx(tx, sponsor, contribution, order, occurredAt, documentsSecret, { matching, expiresAt, yearId: amplifies && year ? year.id : null, yearEmail: amplifies && year ? year.email : null, late: false });
  } else if (deadline) {
    await queueAwaitingDecision(tx, sponsor, contribution, deadline, false);
  }
}

/**
 * Comercio en publicidad que espera la decisión de la entidad (Sprint 5.16c, decisión 78): quienes firman reciben el aviso con su plazo y lo que pasa si no
 * deciden, y el comercio, su «pago recibido» con la versión de las condiciones que aceptó y la fecha en que, como muy tarde, sabrá la respuesta. Si su pago
 * llegó con la campaña ya cerrada, su email lo dice (`sponsor.lateReceived`).
 */
async function queueAwaitingDecision(tx: Db, sponsor: SponsorRow, contribution: ContributionRow, deadline: Date, late: boolean): Promise<void> {
  await notifySigners(tx, sponsor.organizationId, 'sponsor.awaitingDecision', `sponsor:${sponsor.id}`, { sponsorId: sponsor.id, amountCents: sponsor.amountCents, deadline: deadline.toISOString(), late });
  const terms = await acceptedTermsOf(tx, contribution.id);
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `${late ? 'sponsor.lateReceived' : 'sponsor.received'}:${sponsor.id}`,
        templateKey: late ? 'sponsor.lateReceived' : 'sponsor.received',
        locale: contribution.locale,
        toAddress: sponsor.email,
        organizationId: sponsor.organizationId,
        payloadJson: { sponsorId: sponsor.id, amountCents: sponsor.amountCents, deadline: deadline.toISOString(), ...(terms ? { termsVersion: terms.version } : {}) }
      }
    ],
    skipDuplicates: true
  });
}

/** Lo que el aviso de una donación espera en la bandeja de salida si el proveedor de email falla: 30 días. */
const SIGNER_NOTICE_TTL_MS = 30 * 86_400_000;

/** `true` si la campaña ya tiene una bolsa Matching 2x de otro comercio: activa o de un comercio admitido que aún espera activarla. */
async function matchingPoolHeldByOther(tx: Db, initiativeId: number, sponsorId: number): Promise<boolean> {
  const { matchingPoolTotalCents } = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { matchingPoolTotalCents: true } });
  if (matchingPoolTotalCents > 0) return true;
  return (await tx.sponsor.count({ where: { initiativeId, isMatchingPool: true, status: { in: [...ADMITTED_SPONSOR_STATUSES] }, reassignedCents: { lt: tx.sponsor.fields.amountCents }, id: { not: sponsorId } } })) > 0;
}

/**
 * Comercio admitido al cobrarse (Sprint 5.16a): el IVA de la entidad pasa a su Fondo, la categoría del año sube con una ampliación y el comercio recibe su
 * email con sus documentos. Lo que no cambia: su factura de la gestión ya está emitida y su dinero ya está donde dice su asiento.
 */
async function admitOnPaymentInTx(
  tx: Db,
  sponsor: SponsorRow,
  contribution: ContributionRow,
  order: string,
  occurredAt: Date,
  documentsSecret: string | undefined,
  outcome: { matching: boolean; expiresAt: Date; yearId: number | null; yearEmail: string | null; late: boolean }
): Promise<void> {
  await depositEntityVat(tx, sponsor.id, occurredAt);
  if (outcome.yearId !== null) await refreshSponsorCategory(tx, outcome.yearId);
  const level = outcome.yearId === null ? sponsor.categoryLevel : (await tx.sponsor.findUniqueOrThrow({ where: { id: outcome.yearId }, select: { categoryLevel: true } })).categoryLevel;
  const donation = sponsor.mode === 'DONATION';
  const documents = documentsSecret ? { order, sig: signCheckoutResult(documentsSecret, order) } : null;
  // La versión de las condiciones para comercios que aceptó con la casilla (Sprint 5.16b): va en su email, como en el recibo de una familia.
  const terms = await acceptedTermsOf(tx, contribution.id);
  const termsVersion = terms ? { termsVersion: terms.version } : {};
  if (documents) {
    await tx.outboxMessage.createMany({
      data: [
        {
          idempotencyKey: `${donation ? 'sponsor.donationThanks' : 'sponsor.amplified'}:${sponsor.id}`,
          templateKey: donation ? 'sponsor.donationThanks' : 'sponsor.amplified',
          locale: contribution.locale,
          toAddress: sponsor.email,
          organizationId: sponsor.organizationId,
          payloadJson: donation
            ? { sponsorId: sponsor.id, amountCents: sponsor.amountCents, matching: outcome.matching, pool: sponsor.isMatchingPool, late: outcome.late, expiresAt: outcome.expiresAt.toISOString(), ...documents, ...termsVersion }
            : { sponsorId: sponsor.id, amountCents: sponsor.amountCents, level, expiresAt: outcome.expiresAt.toISOString(), otherEmail: false, ...documents, ...termsVersion }
        },
        // Una ampliación pagada desde otro email también se le dice al email del año: el NIF es suyo (auditoría de seguridad del 5.16a, H1).
        ...(!donation && outcome.yearEmail && outcome.yearEmail !== sponsor.email
          ? [
              {
                idempotencyKey: `sponsor.amplified:${sponsor.id}:year`,
                templateKey: 'sponsor.amplified',
                locale: contribution.locale,
                toAddress: outcome.yearEmail,
                organizationId: sponsor.organizationId,
                payloadJson: { sponsorId: sponsor.id, amountCents: sponsor.amountCents, level, expiresAt: outcome.expiresAt.toISOString(), otherEmail: true, ...documents, ...termsVersion }
              }
            ]
          : [])
      ],
      skipDuplicates: true
    });
  }
  if (donation) {
    // Una donación no pasa por la moderación, que es la que avisaba a la entidad: se le dice a quienes firman con el contacto para agradecerlo (decisión 116).
    await notifySigners(tx, sponsor.organizationId, 'sponsor.donationReceived', `sponsor:${sponsor.id}`, {
      sponsorId: sponsor.id,
      initiativeId: contribution.initiativeId,
      amountCents: sponsor.amountCents,
      late: outcome.late,
      // Va a su bolsa Matching 2x: no suma a lo recaudado hasta que duplica donaciones (auditoría financiera del 5.16b, H6).
      matching: sponsor.isMatchingPool,
      // Lleva el contacto de un tercero (`secretFields`): sin fecha propia la bandeja lo daría por caducado a la hora (auditoría financiera del 5.16b, H1).
      expiresAt: new Date(occurredAt.getTime() + SIGNER_NOTICE_TTL_MS).toISOString(),
      business: sponsor.name,
      contactPerson: sponsor.contactPerson,
      email: sponsor.email,
      phone: sponsor.phone
    });
  }
  await tx.auditLog.create({
    data: {
      actorType: 'WEBHOOK',
      organizationId: sponsor.organizationId,
      action: donation ? 'sponsor.donation_received' : 'sponsor.amplified',
      targetType: 'Sponsor',
      targetId: String(sponsor.id),
      metadataJson: { amountCents: sponsor.amountCents, matching: outcome.matching, late: outcome.late, ...(outcome.yearId === null ? {} : { yearId: outcome.yearId, level }) }
    }
  });
}

/**
 * Comercio que dona (o amplía) con la campaña ya fuera de juego: su dinero ya está en su bolsa (lo dice su asiento) y, como no hay moderación, se coloca en
 * el acto con la regla de la entidad (o espera en la bolsa con su plazo y, si vence, pasa al Fondo de actividades). Nunca se devuelve.
 */
async function completeLateAdmittedInTx(
  tx: Db,
  sponsor: SponsorRow,
  contribution: ContributionRow,
  order: string,
  occurredAt: Date,
  invoicing: InvoicingContext | undefined,
  documentsSecret: string | undefined,
  year: { id: number; expiresAt: Date; email: string } | null
): Promise<void> {
  const expiresAt = sponsor.amplifiesId !== null && year ? year.expiresAt : sponsorshipExpiry(occurredAt);
  await tx.sponsor.update({ where: { id: sponsor.id }, data: { status: 'APPROVED', admittedAt: occurredAt, paidAt: occurredAt, expiresAt, reassignedCents: sponsor.amountCents, isMatchingPool: false } });
  // Primero se coloca y después se factura: el mismo orden de bloqueos que la renovación (campañas antes que la fila global).
  await relocateSponsor(tx, sponsor.id, occurredAt);
  await issueFeeInvoice(tx, sponsor, order, occurredAt, invoicing, false);
  await admitOnPaymentInTx(tx, sponsor, contribution, order, occurredAt, documentsSecret, { matching: false, expiresAt, yearId: sponsor.amplifiesId !== null && year ? year.id : null, yearEmail: sponsor.amplifiesId !== null && year ? year.email : null, late: true });
}

/**
 * Patrocinio cobrado con su campaña ya fuera de juego (Sprint 4.2f): su dinero ya está en la bolsa del comercio (lo dice su asiento), no suma a la campaña
 * ni a su 💛 y cuenta como salido de ella (`reassignedCents`). Sigue `PENDING`: la entidad decide si lo admite (se coloca con su regla) o no (se le
 * devuelve el 100 %). Se avisa al momento a quienes firman, porque su plazo corre desde el cobro.
 */
async function completeLateSponsorshipInTx(tx: Db, sponsor: SponsorRow, contribution: ContributionRow, order: string, occurredAt: Date, invoicing: InvoicingContext | undefined, entityLevel: boolean): Promise<void> {
  // Su bolsa Matching 2x ya no se activará en esa campaña: deja de serlo, para que deshacerlo después no toque la bolsa de otro comercio (auditoría
  // financiera del 4.2f, M1).
  const deadline = decisionDeadlineFrom(occurredAt);
  await tx.sponsor.update({ where: { id: sponsor.id }, data: { paidAt: occurredAt, expiresAt: sponsorshipExpiry(occurredAt), reassignedCents: sponsor.amountCents, isMatchingPool: false, decisionDeadlineAt: deadline } });
  await issueFeeInvoice(tx, sponsor, order, occurredAt, invoicing, false);
  // A quienes firman y al comercio, al momento: su plazo de 14 días corre desde el cobro (auditoría de seguridad y legal del 4.2f, I3; decisión 78). El patrocinio
  // de un colegio sin campaña no llega «tarde» a nada: su email es el de siempre.
  await queueAwaitingDecision(tx, sponsor, contribution, deadline, !entityLevel);
  await tx.auditLog.create({ data: { actorType: 'WEBHOOK', organizationId: sponsor.organizationId, action: entityLevel ? 'sponsor.entity_charge_pooled' : 'sponsor.late_charge_pooled', targetType: 'Sponsor', targetId: String(sponsor.id), metadataJson: { amountCents: sponsor.amountCents } } });
}
