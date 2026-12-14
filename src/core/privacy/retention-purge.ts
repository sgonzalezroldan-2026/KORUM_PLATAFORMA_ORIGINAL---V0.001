import { withAuditChainLock } from '@/core/audit/audit-chain-lock';
import { inTransaction, type Db } from '@/lib/db';
import { anonymizedMarker, DECLARABLE_DONATION } from './erasure.service';
import { daysBefore, fiscalCutoff, lastExpiredFiscalYear, RETENTION } from './retention-policy';

/**
 * Pasos de `DATA_RETENTION_PURGE` que solo tocan la base (QA-PRIV02). Los que desvinculan a una persona están en `retention-unlink.ts` y los que borran lo que
 * ya no hace falta (alertas, tareas, solicitudes, descripciones de ideas y altas sin verificar), en `retention-cleanup.ts` (Sprint 5.10b). Cada uno trata como mucho `limit` filas y devuelve cuántas trató:
 * si llega al límite, la tarea vuelve a pasar. Solo anonimiza o borra lo que **ha superado su plazo**; nunca un asiento, una aportación
 * (sus importes), una factura, una firma de liquidación ni la auditoría (6 años, inmutable por trigger: solo admite vaciar IP y navegador y
 * desvincular a la persona al vencer su plazo).
 */

const ANONYMIZED_PREFIX = 'anonimizado:';
/** Marcas definitivas, sin relación con nadie. La de la supresión (`anonimizado:hmac:…`) aún impide firmar dos veces; esta ya no hace falta. */
const FINAL_SIGNATURE_PREFIX = 'anonimizado:firma:';
const FINAL_IDEA_PREFIX = 'anonimizado:idea:';

/** Datos fiscales y emails de aportaciones de ejercicios vencidos (6 años). Los importes y su asiento se conservan; el voto que salió de ellas se suelta. */
export async function purgeExpiredDonorData(db: Db, now: Date, limit: number): Promise<number> {
  const rows = await db.contribution.findMany({
    where: {
      fiscalYear: { lte: lastExpiredFiscalYear(now) },
      OR: [{ donorTaxIdEnc: { not: null } }, { donorTaxIdHmac: { not: null } }, { donorFullName: { not: null } }, { donorProvinceCode: { not: null } }, { guestEmail: { not: null } }, { canonicalEmail: { not: null } }]
    },
    take: limit,
    select: { id: true }
  });
  if (rows.length === 0) return 0;
  const ids = rows.map((row) => row.id);
  await db.ticketPass.updateMany({ where: { contributionId: { in: ids }, NOT: { holderEmail: { startsWith: ANONYMIZED_PREFIX } } }, data: { holderEmail: `${ANONYMIZED_PREFIX}caducado` } });
  // El voto deja de estar unido a la aportación cuando esta pierde su email (Sprint 5.17, `L-112`; tabla de plazos §3.7). Su email ya se anonimizó al año del cierre.
  const votes = await db.resizeVote.findMany({ where: { contributionId: { in: ids } }, select: { id: true, canonicalEmail: true } });
  for (const vote of votes) {
    await db.resizeVote.update({ where: { id: vote.id }, data: { contributionId: null, ...(vote.canonicalEmail.startsWith(ANONYMIZED_PREFIX) ? {} : { canonicalEmail: anonymizedMarker('voto', vote.id) }) } });
  }
  const { count } = await db.contribution.updateMany({
    where: { id: { in: ids } },
    data: { donorTaxIdEnc: null, donorTaxIdHmac: null, donorTaxIdKeyVersion: null, donorFullName: null, donorProvinceCode: null, guestEmail: null, canonicalEmail: null }
  });
  return count;
}

/**
 * Datos fiscales que la supresión conservó porque la donación aún podía entrar en el Modelo 182 (un contracargo en disputa, una campaña sin conseguir) y que
 * ya no pueden entrar: la disputa se perdió o la donación se devolvió (Sprint 5.22a; tabla de plazos §3.2). La supresión deja la donación sin email (ni de la
 * cuenta ni de invitada), así que una fila de una entidad con la Ley 49/2002 acreditada, sin email, con NIF y que ya no es declarable solo puede ser eso. Se borran al momento, sin esperar a los 6 años.
 */
export async function purgeErasedNonDeclarableDonorData(db: Db, limit: number): Promise<number> {
  const rows = await db.contribution.findMany({
    where: { type: 'DONATION', guestEmail: null, canonicalEmail: null, organization: { ley49: true, ley49VerifiedAt: { not: null } }, OR: [{ donorTaxIdEnc: { not: null } }, { donorTaxIdHmac: { not: null } }, { donorFullName: { not: null } }], NOT: DECLARABLE_DONATION },
    take: limit,
    select: { id: true }
  });
  if (rows.length === 0) return 0;
  const { count } = await db.contribution.updateMany({
    where: { id: { in: rows.map((row) => row.id) } },
    data: { donorTaxIdEnc: null, donorTaxIdHmac: null, donorTaxIdKeyVersion: null, donorFullName: null, donorProvinceCode: null }
  });
  return count;
}

/**
 * Declaraciones del Modelo 182 guardadas de ejercicios vencidos (Sprint 5.22a; tabla de plazos §2): el HMAC del NIF de cada donante y su importe ya no
 * sirven para preparar una complementaria. Se borran enteras: no son un asiento ni una factura.
 */
export async function purgeExpiredModel182Filings(db: Db, now: Date, limit: number): Promise<number> {
  const rows = await db.model182Filing.findMany({ where: { fiscalYear: { lte: lastExpiredFiscalYear(now) } }, take: limit, select: { id: true } });
  if (rows.length === 0) return 0;
  return (await db.model182Filing.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } })).count;
}

/**
 * Las condiciones económicas aceptadas al publicar y los textos anteriores de una campaña (tabla de plazos §3.1; N145, Sprint 5.24a): 6 años desde el cierre del
 * ejercicio en que se aceptaron o se sustituyeron. La iniciativa se conserva (la clave es `ON DELETE RESTRICT`, y aquí solo se borran las filas hijas); la base
 * solo deja borrarlas entonces.
 */
export async function purgeExpiredPublicationRecords(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = publicationCutoff(now);
  const [acceptances, texts] = await Promise.all([
    db.tariffAcceptance.findMany({ where: { acceptedAt: { lt: cutoff } }, take: limit, select: { id: true } }),
    db.initiativeTextVersion.findMany({ where: { replacedAt: { lt: cutoff } }, take: limit, select: { id: true } })
  ]);
  let count = 0;
  if (acceptances.length > 0) count += (await db.tariffAcceptance.deleteMany({ where: { id: { in: acceptances.map((row) => row.id) } } })).count;
  if (texts.length > 0) count += (await db.initiativeTextVersion.deleteMany({ where: { id: { in: texts.map((row) => row.id) } } })).count;
  return count;
}

/**
 * Lo aceptado al publicar y los textos anteriores vencen con el ejercicio en la hora de España, pero la base de datos mide el plazo en UTC y no deja borrar antes:
 * entre las 23:00 y las 00:00 UTC del 31 de diciembre vale su corte, el más prudente de los dos, y la tarea no falla.
 */
export const publicationCutoff = (now: Date): Date => new Date(Math.min(fiscalCutoff(now, RETENTION.fiscalYears).getTime(), Date.UTC(now.getUTCFullYear() - RETENTION.fiscalYears, 0, 1)));

/** Firmas de ideas cerradas hace más de un año: dejan de apuntar a una persona, un dispositivo o una red. El recuento de votos no cambia. */
export async function anonymizeOldIdeaSignatures(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = daysBefore(now, RETENTION.ideaSignatureDaysAfterIdea);
  const rows = await db.ideaSignatureAudit.findMany({
    where: { idea: { expiresAt: { lt: cutoff } }, OR: [{ userId: { not: null } }, { deviceId: { not: null } }, { ipSubnetHash: { not: null } }, { NOT: { canonicalEmail: { startsWith: FINAL_SIGNATURE_PREFIX } } }] },
    take: limit,
    select: { id: true }
  });
  for (const row of rows) await db.ideaSignatureAudit.update({ where: { id: row.id }, data: { canonicalEmail: anonymizedMarker('firma', row.id), userId: null, deviceId: null, ipSubnetHash: null } });
  const ideas = await db.idea.findMany({ where: { expiresAt: { lt: cutoff }, NOT: { authorCanonicalEmail: { startsWith: FINAL_IDEA_PREFIX } } }, take: limit, select: { id: true } });
  for (const idea of ideas) await db.idea.update({ where: { id: idea.id }, data: { authorCanonicalEmail: anonymizedMarker('idea', idea.id) } });
  return rows.length + ideas.length;
}

/** Votos de redimensionamiento de votaciones cerradas hace más de un año: el voto se queda, sin la persona detrás (CUMPLIMIENTO §6). */
export async function anonymizeOldResizeVotes(db: Db, now: Date, limit: number): Promise<number> {
  const rows = await db.resizeVote.findMany({
    where: { poll: { closedAt: { lt: daysBefore(now, RETENTION.resizeVoteDaysAfterClose) } }, NOT: { canonicalEmail: { startsWith: ANONYMIZED_PREFIX } } },
    take: limit,
    select: { id: true }
  });
  // El vínculo con la donación se conserva mientras la donación conserve su email (Sprint 5.17, `L-112`): prueba qué eligió quien aportó si reclama su dinero. Se
  // suelta cuando la donación pierde su email (`purgeExpiredDonorData`, 6 años) o si la persona pide la supresión de sus datos (`erasure.service.ts`).
  for (const row of rows) await db.resizeVote.update({ where: { id: row.id }, data: { canonicalEmail: anonymizedMarker('voto', row.id) } });
  return rows.length;
}

/**
 * Conversación de las ideas terminadas hace más de un año (tabla de plazos §3.4): los mensajes de la familia y, desde el Sprint 5.10b, también las respuestas de la
 * entidad, que sin la pregunta no se entienden y pueden aludir a una familia.
 */
export async function purgeOldIdeaChats(db: Db, now: Date, limit: number): Promise<number> {
  const rows = await db.ideaMessage.findMany({ where: { idea: { expiresAt: { lt: daysBefore(now, RETENTION.ideaChatDaysAfterIdea) } } }, take: limit, select: { id: true } });
  if (rows.length === 0) return 0;
  const { count } = await db.ideaMessage.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
  return count;
}

/**
 * Consultas de soporte resueltas hace más de dos años (desde `resolvedAt`, el cierre; Sprint 4.4c), o abiertas hace más de dos años sin resolverse nunca y sin ningún mensaje desde entonces: dejan de tener email, texto, conversación y
 * adjuntos. Queda la fila (código, tema y fechas) para las estadísticas. Reabrir una consulta vacía `resolvedAt`, así que el plazo cuenta desde la última vez que
 * se resolvió (Sprint 5.24a).
 */
export async function purgeResolvedSupportTickets(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = daysBefore(now, RETENTION.supportTicketDaysAfterResolved);
  const rows = await db.supportTicket.findMany({
    where: {
      AND: [
        { OR: [{ status: 'RESOLVED', resolvedAt: { lt: cutoff } }, { status: { not: 'RESOLVED' }, createdAt: { lt: cutoff }, messages: { none: { createdAt: { gte: cutoff } } } }] },
        { OR: [{ senderEmail: { not: null } }, { NOT: { message: '' } }, { messages: { some: {} } }, { attachments: { some: { file: { retainUntil: null, deletedAt: null } } } }] }
      ]
    },
    take: limit,
    select: { id: true }
  });
  if (rows.length === 0) return 0;
  // Sus adjuntos (Sprint 5.20c3d) se marcan antes para que la purga de ficheros los borre en su siguiente pasada: si algo falla entre los dos pasos, el mensaje
  // sigue con texto y vuelve a entrar.
  await db.fileAsset.updateMany({ where: { supportAttachment: { ticketId: { in: rows.map((row) => row.id) } }, retainUntil: null, deletedAt: null }, data: { retainUntil: now } });
  await db.supportMessage.deleteMany({ where: { ticketId: { in: rows.map((row) => row.id) } } });
  const { count } = await db.supportTicket.updateMany({ where: { id: { in: rows.map((row) => row.id) } }, data: { senderEmail: null, message: '', subject: '' } });
  return count;
}

/** El nombre que un voluntario dio a su móvil de portería se vacía a los 90 días de caducar la sesión (la sesión y sus lecturas se conservan, sin nadie detrás). */
export async function purgeGateDeviceLabels(db: Db, now: Date, limit: number): Promise<number> {
  const stale = await db.gateSession.findMany({ where: { deviceLabel: { not: null }, expiresAt: { lt: daysBefore(now, RETENTION.gateDeviceLabelDaysAfterExpiry) } }, take: limit, select: { id: true } });
  if (stale.length === 0) return 0;
  const { count } = await db.gateSession.updateMany({ where: { id: { in: stale.map((row) => row.id) } }, data: { deviceLabel: null } });
  return count;
}

/** Lecturas de la portería y sesiones de los móviles de un evento liquidado, devuelto o cerrado hace más de un año (`L-124`). Primero las lecturas; después, las sesiones que se quedan sin ninguna. */
export async function purgeOldGateReadings(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = daysBefore(now, RETENTION.gateReadingDaysAfterSettlement);
  // Un evento devuelto o cerrado sin ventas no vuelve a cambiar: su última modificación es su cierre (una posterior solo retrasa el borrado).
  // Una venta de vales, además, solo cuando sus vales ya caducaron (Sprint 5.14c): su validez puede llegar a 12 meses después del cierre y un año bisiesto tiene
  // 366 días, así que un año desde la liquidación no basta para estar seguro de que el puesto ya no canjea.
  const ended = {
    OR: [{ status: 'CLOSED' as const, closedAt: { lt: cutoff } }, { status: { in: ['REFUNDED' as const, 'CANCELLED' as const] }, updatedAt: { lt: cutoff } }],
    AND: [{ OR: [{ ticketSubtype: null }, { ticketSubtype: 'EVENT' as const }, { voucherValidUntil: { lt: now } }] }]
  };
  const readings = await db.ticketCheckIn.findMany({ where: { ticketPass: { initiative: ended } }, take: limit, select: { id: true } });
  let count = readings.length > 0 ? (await db.ticketCheckIn.deleteMany({ where: { id: { in: readings.map((row) => row.id) } } })).count : 0;
  if (count >= limit) return count;
  // Una sesión que aún vale (un móvil dentro) no se borra aunque no tenga lecturas.
  const sessions = await db.gateSession.findMany({ where: { initiative: ended, checkIns: { none: {} }, expiresAt: { lt: now } }, take: limit - count, select: { id: true } });
  if (sessions.length > 0) count += (await db.gateSession.deleteMany({ where: { id: { in: sessions.map((row) => row.id) } } })).count;
  return count;
}

/** Dispositivos sin uso en 13 meses (lo que dura su cookie): se borran con sus cuentas, porque la cookie ya no existe en ningún navegador. */
export async function purgeStaleDevices(db: Db, now: Date, limit: number): Promise<number> {
  const stale = await db.device.findMany({ where: { lastSeenAt: { lt: daysBefore(now, RETENTION.deviceDays) } }, take: limit, select: { id: true } });
  if (stale.length === 0) return 0;
  const { count } = await db.device.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  return count;
}

/** HMAC de IP y huella de más de 12 meses, en todas las tablas que los guardan (también la auditoría, que lo admite). */
export async function purgeNetworkHashes(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = daysBefore(now, RETENTION.networkHashDays);
  const devices = await db.device.findMany({ where: { lastSeenAt: { lt: cutoff }, fingerprintHmac: { not: null } }, take: limit, select: { id: true } });
  const signatures = await db.ideaSignatureAudit.findMany({ where: { createdAt: { lt: cutoff }, ipSubnetHash: { not: null } }, take: limit, select: { id: true } });
  const cosigns = await db.doubleCheckSignature.findMany({ where: { signedAt: { lt: cutoff }, signerIpHash: { not: null } }, take: limit, select: { id: true } });
  const results = await Promise.all([
    devices.length ? db.device.updateMany({ where: { id: { in: devices.map((row) => row.id) } }, data: { fingerprintHmac: null } }) : { count: 0 },
    signatures.length ? db.ideaSignatureAudit.updateMany({ where: { id: { in: signatures.map((row) => row.id) } }, data: { ipSubnetHash: null } }) : { count: 0 },
    cosigns.length ? db.doubleCheckSignature.updateMany({ where: { id: { in: cosigns.map((row) => row.id) } }, data: { signerIpHash: null } }) : { count: 0 },
    // El trigger de la auditoría solo deja vaciar los dos campos a la vez y nada más, con 12 meses; con ellos, la sal de su huella en la cadena (Sprint
    // 5.11a), para que la huella que queda no permita volver a unir la fila con esa red. Con el candado de la cadena: el sellado no la lee a medias.
    withAuditChainLock(db, async (tx) => {
      const audits = await tx.auditLog.findMany({ where: { occurredAt: { lt: cutoff }, OR: [{ ipHash: { not: null } }, { userAgent: { not: null } }] }, take: limit, select: { id: true } });
      return audits.length ? tx.auditLog.updateMany({ where: { id: { in: audits.map((row) => row.id) } }, data: { ipHash: null, userAgent: null, networkNonce: null } }) : { count: 0 };
    })
  ]);
  return results.reduce((total, result) => total + result.count, 0);
}

/** Notificaciones de más de 12 meses: se vacía su contenido y su destinatario; queda constancia de que se enviaron. */
export async function purgeOldNotifications(db: Db, now: Date, limit: number): Promise<number> {
  const rows = await db.outboxMessage.findMany({
    where: { status: { in: ['SENT', 'FAILED', 'CANCELLED'] }, createdAt: { lt: daysBefore(now, RETENTION.notificationDays) }, NOT: { toAddress: '' } },
    take: limit,
    select: { id: true }
  });
  if (rows.length === 0) return 0;
  const { count } = await db.outboxMessage.updateMany({ where: { id: { in: rows.map((row) => row.id) } }, data: { toAddress: '', payloadJson: {}, lastError: null } });
  return count;
}

/**
 * Consentimientos sustituidos por otro posterior hace más de 3 años, y todos los de cuentas suprimidas hace más de 3 años. El más reciente
 * de cada persona y finalidad sigue vigente y no se borra, así que se recorre con cursor (`afterId`): si no, esos ocuparían siempre el lote.
 */
export async function purgeSupersededConsents(db: Db, now: Date, limit: number, afterId = 0): Promise<{ deleted: number; scanned: number; lastId: number }> {
  const cutoff = daysBefore(now, RETENTION.consentDaysAfterSuperseded);
  const candidates = await db.consentRecord.findMany({ where: { createdAt: { lt: cutoff }, id: { gt: afterId } }, orderBy: { id: 'asc' }, take: limit, select: { id: true, userId: true, deviceId: true, subjectEmailHmac: true, purpose: true } });
  const deletable = new Set<number>();
  const newestBySubject = new Map<string, number | null>();
  for (const row of candidates) {
    const subject = row.userId ? { userId: row.userId } : row.deviceId ? { deviceId: row.deviceId, userId: null } : row.subjectEmailHmac ? { subjectEmailHmac: row.subjectEmailHmac, userId: null, deviceId: null } : null;
    // Sin titular (dispositivo ya borrado, sin email): no hay nadie a quien siga obligando.
    if (!subject) {
      deletable.add(row.id);
      continue;
    }
    const key = `${JSON.stringify(subject)}:${row.purpose}`;
    if (!newestBySubject.has(key)) {
      const newest = await db.consentRecord.findFirst({ where: { ...subject, purpose: row.purpose, createdAt: { lt: cutoff } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
      newestBySubject.set(key, newest?.id ?? null);
    }
    if (newestBySubject.get(key) !== row.id) deletable.add(row.id);
  }
  const erasedOwners = await db.consentRecord.findMany({ where: { user: { gdprAnonymizedAt: { lt: cutoff } } }, take: limit, select: { id: true } });
  for (const row of erasedOwners) deletable.add(row.id);
  const lastId = candidates.at(-1)?.id ?? afterId;
  if (deletable.size === 0) return { deleted: 0, scanned: candidates.length, lastId };
  const { count } = await db.consentRecord.deleteMany({ where: { id: { in: [...deletable] } } });
  return { deleted: count, scanned: candidates.length, lastId };
}

/** Webhooks de pago de ejercicios vencidos (6 años). Los rechazados por firma ya los purga `OPS_HOUSEKEEPING` a los 90 días. */
export async function purgeExpiredWebhooks(db: Db, now: Date, limit: number): Promise<number> {
  const rows = await db.webhookEvent.findMany({ where: { receivedAt: { lt: fiscalCutoff(now, RETENTION.paymentWebhookYears) } }, take: limit, select: { id: true } });
  if (rows.length === 0) return 0;
  const { count } = await db.webhookEvent.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
  return count;
}

/** Sesiones caducadas (con su IP y navegador, que guarda la capa de acceso) y códigos o enlaces de acceso caducados. */
export async function purgeExpiredSessions(db: Db, now: Date, limit: number): Promise<number> {
  const sessions = await db.session.findMany({ where: { expiresAt: { lt: now } }, take: limit, select: { id: true } });
  const verifications = await db.verification.findMany({ where: { expiresAt: { lt: now } }, take: limit, select: { id: true } });
  const [a, b] = await Promise.all([
    sessions.length ? db.session.deleteMany({ where: { id: { in: sessions.map((row) => row.id) } } }) : { count: 0 },
    verifications.length ? db.verification.deleteMany({ where: { id: { in: verifications.map((row) => row.id) } } }) : { count: 0 }
  ]);
  return a.count + b.count;
}

/**
 * Cuentas creadas al invitar a alguien a firmar por una entidad (cofirma o relevo) que nunca se activaron (Sprint 4.2e, auditoría I6): sin contraseña ni
 * email verificado, sin sesiones, cargos, aportaciones ni consentimientos, de hace más de 30 días, sin invitación abierta ni relevo pendiente hacia
 * ellas. Guardaban el nombre y el email que escribió otra persona sin ningún servicio detrás. Cada una se borra en su transacción, comprobando otra vez
 * que sigue igual; si algo la referencia (una restricción de la base), se deja.
 */
export async function purgeUnactivatedInvitees(db: Db, now: Date, limit: number): Promise<number> {
  const untouched = {
    emailVerified: false,
    isSuperadmin: false,
    gdprAnonymizedAt: null,
    createdAt: { lt: daysBefore(now, RETENTION.unactivatedInviteeDays) },
    accounts: { none: {} },
    sessions: { none: {} },
    memberships: { none: {} },
    contributions: { none: {} },
    consentRecords: { none: {} },
    privacyRequests: { none: {} },
    walletSubscriptions: { none: {} },
    paymentMethodTokens: { none: {} },
    walletTransactions: { none: {} },
    escrowLedgerEntries: { none: {} },
    doubleCheckSignatures: { none: {} },
    doubleCheckChallenges: { none: {} },
    activityFundPayouts: { none: {} }
  };
  const rows = await db.user.findMany({ where: untouched, take: limit, select: { id: true } });
  let deleted = 0;
  for (const { id } of rows) {
    const [invitations, handovers] = await Promise.all([
      db.verification.count({ where: { identifier: { startsWith: `korum-invite:${id}:` }, expiresAt: { gt: now } } }),
      db.signerHandover.count({ where: { incomingUserId: id, status: { in: ['AWAITING_CONSENT', 'INVITED'] } } })
    ]);
    if (invitations > 0 || handovers > 0) continue;
    try {
      deleted += await inTransaction(db, async (tx) => {
        await tx.verification.deleteMany({ where: { identifier: { startsWith: `korum-invite:${id}:` } } });
        const { count } = await tx.user.deleteMany({ where: { id, ...untouched } });
        return count;
      });
    } catch {
      // Algún dato la sigue usando (una firma de idea, un dispositivo…): no es una cuenta vacía y se queda.
    }
  }
  return deleted;
}

/** Un comercio que dejó de estar sin cobro mientras se purgaba: su transacción se deshace entera. */
class PurgeRaceError extends Error {
  constructor(sponsorId: number) {
    super(`El comercio ${sponsorId} cambió mientras se purgaba: se deja como estaba.`);
    this.name = 'PurgeRaceError';
  }
}

/**
 * Comercios que empezaron a patrocinar y nunca pagaron (`PENDING` sin `paidAt`) hace más de 30 días: se borran con su cobro fallido o abandonado.
 * Guardaban contacto y CIF cifrado sin ningún servicio detrás (minimización). Solo si ese cobro no movió dinero: ni asientos, ni repartos, ni
 * movimientos de Mi Hucha. Cada comercio se borra en su transacción, comprobando otra vez que sigue sin cobro (un pago que llegara entre la lectura y
 * el borrado lo deja intacto). Un comercio sin cobro no puede tener logotipo (solo se sube a los cobrados).
 */
export async function purgeUnpaidSponsors(db: Db, now: Date, limit: number): Promise<number> {
  const untouched = { status: { in: ['PENDING' as const, 'FAILED' as const] }, ledgerJournals: { none: {} }, payoutSplits: { none: {} }, walletTransactions: { none: {} } };
  const rows = await db.sponsor.findMany({
    where: { status: 'PENDING', paidAt: null, createdAt: { lt: daysBefore(now, RETENTION.unpaidSponsorDays) }, escrowLedgerEntries: { none: {} }, invoices: { none: {} }, OR: [{ contribution: null }, { contribution: untouched }] },
    take: limit,
    select: { id: true }
  });
  let deleted = 0;
  for (const { id } of rows) {
    try {
      deleted += await inTransaction(db, async (tx) => {
        const sponsor = await tx.sponsor.findUnique({ where: { id }, select: { status: true, paidAt: true, contribution: { select: { id: true, status: true, initiativeId: true } } } });
        if (!sponsor || sponsor.status !== 'PENDING' || sponsor.paidAt !== null) return 0;
        if (sponsor.contribution) {
          // Desde el Sprint 5.16b el inicio del pago guarda la aceptación de las condiciones con el cobro: de un pago que nunca se completó no hay nada que
          // acreditar y se borra con él (como la de un alta sin verificar). Antes se bloquea la campaña del cobro, la misma fila que bloquea el webhook que lo
          // confirma (`loadLockedContribution`): o espera, o ya lo ha confirmado y el cobro no está intacto. Si deja de estarlo, se deshace todo: la aceptación
          // de un pago cobrado no se pierde (auditoría financiera del 5.16b, H4).
          await tx.initiative.update({ where: { id: sponsor.contribution.initiativeId }, data: { updatedAt: new Date() } });
          if ((await tx.contribution.count({ where: { id: sponsor.contribution.id, ...untouched } })) === 0) return 0;
          await tx.legalAcceptance.deleteMany({ where: { contributionId: sponsor.contribution.id, source: 'pago' } });
          const { count } = await tx.contribution.deleteMany({ where: { id: sponsor.contribution.id, ...untouched } });
          if (count !== 1) throw new PurgeRaceError(id);
        }
        const { count } = await tx.sponsor.deleteMany({ where: { id, status: 'PENDING', paidAt: null } });
        if (count !== 1) throw new PurgeRaceError(id);
        return count;
      });
    } catch (error) {
      // Un comercio que cambió mientras se borraba se deja para la próxima pasada; los demás siguen.
      if (!(error instanceof PurgeRaceError)) throw error;
    }
  }
  return deleted;
}