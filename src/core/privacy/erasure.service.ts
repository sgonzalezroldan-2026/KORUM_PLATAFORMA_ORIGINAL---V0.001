import { KEPT_DONATION_WHERE } from '@/core/tax/kept-donation';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { Keyring } from '@/core/security/crypto';
import { clearFingerprintsOf, ideaSignerMarker } from '@/core/security/device-quorum.service';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { assertVerifiedActor, revalidateActor, type VerifiedAccountActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import type { Prisma } from '@/generated/prisma/client';
import { pendingAccessCodesWhere } from '@/lib/auth/access-codes';
import { inTransaction, type Db } from '@/lib/db';
import { writeAudit } from '@/services/audit/audit.service';
import { deleteStoredCard } from '@/services/payments/card-tokens';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { openImageRemovalWhere } from '@/core/support/support-thread-rules';
import { wipeErasedTicketInTx } from '@/services/support/support-thread';

/**
 * Derecho de supresión (RGPD art. 17, QA-REG03). La persona deja de ser identificable y **se conserva lo que exige la ley**:
 *
 * - **Se anonimiza:** nombre, email (de la cuenta y, si su email está verificado, de sus compras como invitada y sus entradas), NIF de la
 *   cuenta, domicilio, mensajes (los suyos y las respuestas del centro en su conversación), soporte, votos de redimensionamiento e identificadores de dispositivo (email en `DeviceAccount`, firmas e
 *   ideas propuestas) y huellas. En firmas e ideas queda un HMAC (`ideaSignerMarker`) para que no pueda volver a firmar la misma idea.
 * - **Se borra:** sesiones, credenciales, códigos de acceso, 2FA y llaves de acceso; los cargos que no firman. Las tarjetas se revocan y se
 *   borran en Paycomet; si Paycomet no responde, la supresión sigue y la purga semanal reintenta el borrado.
 * - **Se conserva:** los asientos, las aportaciones (importes y fechas) y las firmas de liquidaciones, sin nadie identificable detrás; y el NIF,
 *   nombre y provincia de las donaciones **declarables en el Modelo 182** (completadas, sin reembolso, en entidad con Ley 49/2002 verificada),
 *   que la entidad debe poder acreditar (RGPD art. 17.3.b). `DATA_RETENTION_PURGE` las borra al vencer su plazo (6 años).
 * - **No se borran filas `DeviceAccount`:** el orden de las demás cuentas del dispositivo se calcula con ellas (regla padre y madre).
 *
 * No se puede suprimir a quien firma en una entidad (primero se le da de baja del cargo), al Super-Admin, ni con saldo en el monedero regulado.
 */

export type ErasureRequester = { kind: 'self'; actor: VerifiedAccountActor } | { kind: 'system'; reason: 'INACTIVITY' } | { kind: 'superadmin'; actor: VerifiedSuperadminActor };
export type ErasureBlock = 'SUPERADMIN_ACCOUNT' | 'ACTIVE_SIGNER' | 'WALLET_BALANCE' | 'NOT_ACCOUNT_OWNER';

export class ErasureBlockedError extends Error {
  constructor(readonly reason: ErasureBlock) {
    super(`No se puede suprimir la cuenta: ${reason}`);
    this.name = 'ErasureBlockedError';
  }
}

export interface ErasureDeps {
  paymentProvider: () => Promise<PaymentProvider>;
  keyring: Keyring;
  /** `DATA_HMAC_SECRET`, para la marca que impide volver a firmar la misma idea. */
  hmacSecret: string;
}

export interface ErasureResult {
  status: 'ERASED' | 'ALREADY_ERASED';
  /** Tarjetas que Paycomet no confirmó borrar: están revocadas y la purga semanal lo reintenta. */
  cardsPendingDeletion: number;
  /** Donaciones declarables cuyos datos fiscales se conservan por obligación legal. */
  retainedFiscalRecords: number;
}

/** Email técnico de una cuenta suprimida: único, no enrutable (`.invalid`, RFC 2606) y sin rastro del original. */
export const anonymizedEmailOf = (userId: string) => `suprimida-${userId}@anonimizado.invalid`;
/** Marca que sustituye a un email en tablas que exigen un valor (y a veces único): pases, dispositivos, votos. */
export const anonymizedMarker = (scope: string, id: string | number) => `anonimizado:${scope}:${id}`;

/**
 * Lo que puede entrar en el Modelo 182 (`exportModel182`): solo eso hay obligación de conservar. También un contracargo aún en disputa: si KORUM la gana, la
 * donación vuelve a contar (N36, Sprint 5.22a). Si después deja de poder entrar (la disputa se pierde, la campaña se devuelve), la tarea de purga borra lo
 * que se conservó (`purgeErasedNonDeclarableDonorData`).
 */
export const DECLARABLE_DONATION = {
  type: 'DONATION',
  OR: [{ status: 'COMPLETED', ...KEPT_DONATION_WHERE }, { status: 'CHARGEBACK', chargebackCase: { is: { OR: [{ outcome: null }, { outcome: 'WON' }] } }, ...KEPT_DONATION_WHERE }],
  donorTaxIdEnc: { not: null },
  organization: { ley49: true, ley49VerifiedAt: { not: null } }
} satisfies Prisma.ContributionWhereInput;

interface ErasedUser {
  id: string;
  email: string;
  canonicalEmail: string;
  emailVerified: boolean;
  isSuperadmin: boolean;
  walletBalanceCents: number;
}

async function blockOf(db: Db, user: Pick<ErasedUser, 'id' | 'isSuperadmin' | 'walletBalanceCents'>): Promise<ErasureBlock | null> {
  if (user.isSuperadmin) return 'SUPERADMIN_ACCOUNT';
  if (user.walletBalanceCents !== 0) return 'WALLET_BALANCE';
  const signer = await db.organizationMember.findFirst({ where: { userId: user.id, role: { in: [...SIGNER_ROLES] } }, select: { id: true } });
  return signer ? 'ACTIVE_SIGNER' : null;
}

/** Borra las tarjetas en Paycomet antes de tocar la base: la llamada externa nunca va dentro de una transacción. Nunca impide la supresión. */
export async function deleteCardsOf(db: Db, deps: Pick<ErasureDeps, 'paymentProvider' | 'keyring'>, where: Prisma.PaymentMethodTokenWhereInput, now: Date): Promise<{ deleted: number; pending: number }> {
  const cards = await db.paymentMethodToken.findMany({ where: { ...where, providerDeletedAt: null }, select: { id: true } });
  const result = { deleted: 0, pending: 0 };
  if (cards.length === 0) return result;
  let provider: PaymentProvider | null = null;
  try {
    provider = await deps.paymentProvider();
  } catch {
    // Paycomet sin configurar o inaccesible: las tarjetas se revocan igual y el borrado queda pendiente.
  }
  for (const card of cards) {
    const outcome = provider ? await deleteStoredCard(db, provider, deps.keyring, card.id, now) : 'FAILED';
    if (outcome === 'DELETED') {
      result.deleted += 1;
      continue;
    }
    result.pending += 1;
    if (!provider) await db.paymentMethodToken.updateMany({ where: { id: card.id, revokedAt: null }, data: { revokedAt: now } });
    await raiseAlert(
      db,
      outcome === 'UNREADABLE'
        ? { type: 'ENCRYPTION_KEY_MISSING', severity: 'CRITICAL', dedupeKey: 'key-missing:PaymentMethodToken', targetType: 'PaymentMethodToken', targetId: String(card.id), detail: { table: 'PaymentMethodToken', lastId: card.id } }
        : { type: 'CARD_DELETE_FAILED', severity: 'WARNING', dedupeKey: `card-delete:${card.id}`, targetType: 'PaymentMethodToken', targetId: String(card.id), detail: { paymentMethodTokenId: card.id } },
      now
    );
  }
  return result;
}

async function anonymizeRecords(tx: Db, user: ErasedUser, hmacSecret: string, now: Date): Promise<number> {
  // Las compras como invitada solo se atribuyen a la cuenta si su email está verificado: si no, serían las de quien sí lo controla.
  const mine: Prisma.ContributionWhereInput = user.emailVerified ? { OR: [{ userId: user.id }, { canonicalEmail: user.canonicalEmail }] } : { userId: user.id };
  // Sus donaciones, antes de soltarlas: un voto se encuentra también por la donación desde la que se emitió (si cambió de email, el voto conserva el anterior).
  const mineIds = (await tx.contribution.findMany({ where: mine, select: { id: true } })).map((row) => row.id);
  // Primero las entradas (se localizan por su compra) y después las compras, que pierden el email con el que se encuentran.
  await tx.ticketPass.updateMany({ where: { OR: [{ contribution: mine }, ...(user.emailVerified ? [{ holderEmail: user.email }] : [])] }, data: { holderEmail: anonymizedMarker('pase', user.id) } });
  const fiscal = await tx.contribution.updateMany({ where: { AND: [mine, DECLARABLE_DONATION] }, data: { guestEmail: null, canonicalEmail: null } });
  await tx.contribution.updateMany({
    where: { AND: [mine, { NOT: DECLARABLE_DONATION }] },
    data: { guestEmail: null, canonicalEmail: null, donorFullName: null, donorProvinceCode: null, donorTaxIdEnc: null, donorTaxIdHmac: null, donorTaxIdKeyVersion: null }
  });

  await tx.deviceAccount.updateMany({ where: { userId: user.id }, data: { canonicalEmail: anonymizedMarker('cuenta', user.id) } });
  const signerMarker = ideaSignerMarker(hmacSecret, user.canonicalEmail);
  // Por email, solo las firmas sin cuenta: una firma con el mismo email de otra cuenta (que lo tuvo antes) no es de esta persona, y
  // marcar las dos chocaría con la unicidad por idea.
  const byEmail = user.emailVerified ? [{ canonicalEmail: user.canonicalEmail, userId: null }] : [];
  await tx.ideaSignatureAudit.updateMany({ where: { OR: [{ userId: user.id }, ...byEmail] }, data: { canonicalEmail: signerMarker } });
  // Lo que la familia escribió en el chat de sus propuestas es texto libre y puede delatarla: se borra, y con ello las respuestas del centro, que sin la pregunta
  // no se entienden y pueden aludir a ella (tabla de plazos §3.4, Sprint 5.10b).
  if (user.emailVerified) await tx.ideaMessage.deleteMany({ where: { idea: { authorCanonicalEmail: user.canonicalEmail } } });
  if (user.emailVerified) await tx.idea.updateMany({ where: { authorCanonicalEmail: user.canonicalEmail }, data: { authorCanonicalEmail: signerMarker } });
  const voteOwners = [...(user.emailVerified ? [{ canonicalEmail: user.canonicalEmail }] : []), ...(mineIds.length > 0 ? [{ contributionId: { in: mineIds } }] : [])];
  // Desde el Sprint 5.17 (`L-112`) un voto anonimizado al año sigue unido a su donación: la supresión lo suelta también.
  const votes =
    voteOwners.length > 0
      ? await tx.resizeVote.findMany({ where: { OR: voteOwners, NOT: { AND: [{ canonicalEmail: { startsWith: 'anonimizado:' } }, { contributionId: null }] } }, select: { id: true, canonicalEmail: true } })
      : [];
  for (const vote of votes) {
    await tx.resizeVote.update({ where: { id: vote.id }, data: { contributionId: null, ...(vote.canonicalEmail.startsWith('anonimizado:') ? {} : { canonicalEmail: anonymizedMarker('voto', vote.id) }) } });
  }

  const messages = { OR: [{ userId: user.id }, ...(user.emailVerified ? [{ toAddress: user.email }] : [])] };
  await tx.outboxMessage.updateMany({ where: { ...messages, status: { in: ['PENDING', 'SENDING', 'FAILED'] } }, data: { status: 'CANCELLED' } });
  await tx.outboxMessage.updateMany({ where: messages, data: { toAddress: anonymizedEmailOf(user.id), payloadJson: {}, lastError: null } });
  // Las consultas de soporte (sobre todo las de «Corregir mis datos») llevan datos personales en texto libre: se vacían con el email, no solo el email.
  // Las que la persona escribió en nombre de su entidad hacia KORUM (`fromOrganization`) son de la entidad: solo se suelta su email (Sprint 4.4c).
  // Se encuentran por su autora (`senderUserId`, Sprint 5.10b) y, si el email está verificado, también por él (las que no tienen autora guardada).
  const ownTickets = { OR: [{ senderUserId: user.id }, ...(user.emailVerified ? [{ senderEmail: user.email }] : [])] };
  // Una petición de retirar una imagen (`L-008`) sin resolver conserva su texto y su conversación, sin email ni autora, hasta que se resuelve (`wipeErasedTicketInTx`):
  // sin ellos no se sabría qué imagen quitar y la promesa de las 72 horas se perdería sin que nadie lo supiera.
  const pendingRemovals = (await tx.supportTicket.findMany({ where: { AND: [ownTickets, { fromOrganization: false }, openImageRemovalWhere()] }, select: { id: true } })).map((row) => row.id);
  // La conversación (Sprint 5.24a) se borra con la consulta, antes de soltar a su autora (con la que se encuentra).
  await tx.supportMessage.deleteMany({ where: { ticket: { ...ownTickets, fromOrganization: false, id: { notIn: pendingRemovals } } } });
  await tx.supportTicket.updateMany({ where: { ...ownTickets, fromOrganization: false, id: { notIn: pendingRemovals } }, data: { senderEmail: null, senderUserId: null, subject: '', message: '' } });
  await tx.supportTicket.updateMany({ where: { id: { in: pendingRemovals } }, data: { senderEmail: null, senderUserId: null } });
  // Si alguien la resolvió mientras tanto, ya nadie más la vaciaría: se vacía ahora (con la fila bloqueada por la escritura anterior).
  for (const id of pendingRemovals) await wipeErasedTicketInTx(tx, id);
  await tx.supportTicket.updateMany({ where: { ...ownTickets, fromOrganization: true }, data: { senderEmail: null, senderUserId: null } });
  await tx.consentRecord.updateMany({ where: { userId: user.id }, data: { subjectEmailHmac: null } });
  await tx.walletSubscription.updateMany({ where: { userId: user.id, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } }, data: { status: 'CANCELLED', statusReason: 'ACCOUNT_ERASED', statusChangedAt: now } });
  await clearFingerprintsOf(tx, user.id);
  return fiscal.count;
}

async function wipeAccount(tx: Db, user: ErasedUser, now: Date): Promise<void> {
  await tx.organizationMember.deleteMany({ where: { userId: user.id } });
  await tx.session.deleteMany({ where: { userId: user.id } });
  await tx.account.deleteMany({ where: { userId: user.id } });
  await tx.twoFactor.deleteMany({ where: { userId: user.id } });
  await tx.passkey.deleteMany({ where: { userId: user.id } });
  // Códigos y enlaces de acceso pendientes de su email, por su forma exacta (un `endsWith` borraría los de otra cuenta cuyo email acaba igual).
  await tx.verification.deleteMany({ where: pendingAccessCodesWhere([user.email, user.canonicalEmail]) });
  await tx.verification.deleteMany({ where: { identifier: { in: [`korum-email-change:${user.id}`, `korum-email-revert:${user.id}`, `korum-email-lock:${user.id}`] } } });
  // Invitaciones a firmar por una entidad (cofirma o relevo): su identificador lleva la cuenta, no el email.
  await tx.verification.deleteMany({ where: { identifier: { startsWith: `korum-invite:${user.id}:` } } });
  // Relevos de firmantes hacia esta persona: el abierto se cierra y el nombre que escribió quien la propuso se anonimiza en todos (el rastro de quién
  // salió y quién entró se conserva con los identificadores de cuenta).
  await tx.signerHandover.updateMany({ where: { incomingUserId: user.id, status: { in: ['AWAITING_CONSENT', 'INVITED'] } }, data: { status: 'CANCELLED', closedAt: now } });
  await tx.signerHandover.updateMany({ where: { incomingUserId: user.id }, data: { displayName: 'anonimizado' } });
  await tx.paymentMethodToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
  await tx.user.update({
    where: { id: user.id },
    data: {
      name: '',
      email: anonymizedEmailOf(user.id),
      canonicalEmail: anonymizedEmailOf(user.id),
      emailVerified: false,
      emailVerifiedAt: null,
      image: null,
      twoFactorEnabled: false,
      nifEnc: null,
      nifHmac: null,
      nifKeyVersion: null,
      provinceCode: null,
      postalCode: null,
      walletExternalId: null,
      activeOrganizationId: null,
      inactivityNoticeAt: null,
      gdprAnonymizedAt: now
    }
  });
}

export async function erasePersonalData(db: Db, deps: ErasureDeps, input: { userId: string; requestedBy: ErasureRequester; requestId?: number }, now: Date = new Date()): Promise<ErasureResult> {
  const { requestedBy } = input;
  if (requestedBy.kind === 'superadmin') assertVerifiedActor(requestedBy.actor, 'verified-superadmin', 'privacy.erasure', now);
  if (requestedBy.kind === 'self') {
    assertVerifiedActor(requestedBy.actor, 'verified-account', 'privacy.erasure', now);
    // Una persona solo suprime su propia cuenta.
    if (requestedBy.actor.userId !== input.userId) throw new ErasureBlockedError('NOT_ACCOUNT_OWNER');
  }
  const user = await db.user.findUniqueOrThrow({ where: { id: input.userId }, select: { id: true, email: true, canonicalEmail: true, emailVerified: true, isSuperadmin: true, walletBalanceCents: true, gdprAnonymizedAt: true } });
  if (user.gdprAnonymizedAt) return { status: 'ALREADY_ERASED', cardsPendingDeletion: 0, retainedFiscalRecords: 0 };
  const actorType = requestedBy.kind === 'system' ? 'SYSTEM' : 'USER';
  const actorUserId = requestedBy.kind === 'system' ? null : requestedBy.actor.userId;
  const block = await blockOf(db, user);
  if (block) {
    await writeAudit(db, { actorType, actorUserId, action: 'privacy.erasure_blocked', targetType: 'User', targetId: user.id, metadata: { reason: block } });
    throw new ErasureBlockedError(block);
  }

  const cards = await deleteCardsOf(db, deps, { userId: user.id }, now);
  const retainedFiscalRecords = await inTransaction(db, async (tx) => {
    if (requestedBy.kind !== 'system') await revalidateActor(tx, requestedBy.actor, 'privacy.erasure', now);
    // Bloquea la cuenta y vuelve a comprobarlo todo: entre la comprobación y aquí, alguien podría haberle dado un cargo.
    const locked = await tx.user.update({ where: { id: user.id }, data: { updatedAt: now }, select: { gdprAnonymizedAt: true } });
    if (locked.gdprAnonymizedAt) return 0;
    const lateBlock = await blockOf(tx, user);
    if (lateBlock) throw new ErasureBlockedError(lateBlock);

    const retained = await anonymizeRecords(tx, user, deps.hmacSecret, now);
    await wipeAccount(tx, user, now);
    if (input.requestId !== undefined) {
      await tx.privacyRequest.updateMany({ where: { id: input.requestId, userId: user.id, status: { in: ['RECEIVED', 'IN_PROGRESS'] } }, data: { status: 'COMPLETED', completedAt: now } });
    }
    await writeAudit(tx, {
      actorType,
      actorUserId,
      action: 'privacy.erasure_completed',
      targetType: 'User',
      targetId: user.id,
      metadata: { requestedBy: requestedBy.kind, retainedFiscalRecords: retained, cardsPendingDeletion: cards.pending }
    });
    return retained;
  });
  return { status: 'ERASED', cardsPendingDeletion: cards.pending, retainedFiscalRecords };
}
