import { revokeHandoverInvitation, revokePendingCosignerInvitations } from '@/core/onboarding/invitations';
import { anonymizedMarker } from '@/core/privacy/erasure.service';
import { inTransaction, type Db } from '@/lib/db';
import { withdrawOpenServicesOnCloseInTx } from '@/services/admin/korum-services.service';

/**
 * Cierre de una entidad al terminar los 30 días de descarga (Sprint 5.10d; contrato de encargo §14, tabla de plazos §3.9), dentro de una sola transacción:
 *
 * 1. **Se cierra el acceso** (`archivedAt`): el panel no se abre, la página deja de ser pública y de salir en el buscador (todas las consultas públicas y de acceso
 *    filtran por `archivedAt`). Se anulan relevos, invitaciones, enlaces de firma, PIN y sesiones de portería, y se dan de baja todos los cargos (las firmas
 *    se conservan: guardan la fila de su cargo sin clave foránea).
 * 2. **Se borra o se anonimiza lo que la entidad trataba como responsable** (cláusula 14.4): las ideas y sus conversaciones (el texto y quién las propuso o firmó,
 *    esto último por lotes antes del cierre), las consultas de las familias a la entidad (email y textos, como su purga de siempre; las dirigidas a KORUM son de KORUM), los voluntarios de portería (su cargo y el nombre de su móvil), las
 *    imágenes (logotipo, portada, fotos Antes/Después y logotipos de comercios: dejan de enlazarse y la purga semanal borra el fichero) y lo que la entidad
 *    publicaba de cada comercio (su ventaja). El contacto, la facturación y los pagos de cada comercio los conserva KORUM con sus plazos (tabla §3.8).
 * 3. **Se conserva**: los asientos, las firmas, las liquidaciones y las facturas (obligación de KORUM); los datos fiscales de los donantes y el registro de
 *    actividad, como copia bloqueada que solo abre el equipo de KORUM para una reclamación o una autoridad (cláusula 14.5); y los documentos del titular y la
 *    aceptación de sus condiciones, cuyo plazo de 6 años empieza a contar aquí.
 * 4. **Mi Hucha:** las aportaciones mensuales a la entidad se cancelan (`ENTITY_CLOSED`) y su tarjeta, si ya no la usa otra, queda para que la purga semanal la
 *    borre en PAYCOMET.
 */

const IMAGE_PURPOSES = ['ORG_LOGO', 'ORG_BANNER', 'INITIATIVE_COVER', 'INITIATIVE_BEFORE', 'INITIATIVE_AFTER', 'SPONSOR_LOGO'] as const;

export interface ClosureSummary {
  ideas: number;
  tickets: number;
  volunteers: number;
  images: number;
  pledges: number;
}

const BATCH = 200;

/**
 * Quién propuso y quién firmó cada idea de la entidad, anonimizado por lotes de 200 (cada lote, su propia transacción corta): en una entidad con miles de firmas no
 * cabe en la transacción del cierre (auditoría de seguridad del 5.10d, M5). Cada fila lleva su propia marca, porque la firma es única por idea y email (la misma
 * marca que usa la supresión de una cuenta). Es idempotente: lo ya anonimizado no se vuelve a tocar.
 *
 * Cada lote empieza por `stop` (que bloquea la fila de la entidad y mira si aún se puede cerrar) y **el último lote y `finish` (el cierre) van en la misma
 * transacción** (Sprint 5.20c3c, N90): una deuda que nace a la vez bloquea esa misma fila (su trigger `EntityDebt_open_entity`), así que o llega antes y `stop`
 * la ve sin limpiar nada de ese lote, o espera al cierre y la base ya no la deja nacer. Ya no se limpia todo y después no se cierra. En una entidad con más de un
 * lote, una deuda que nazca entre dos lotes para la limpieza a medias: ya habían pasado los 30 días de descarga y la baja espera, sin plazo, a quedar a 0.
 */
export async function anonymizeEntityContent<T>(
  db: Db,
  organizationId: string,
  stop: (tx: Db) => Promise<boolean>,
  finish: (tx: Db) => Promise<T>
): Promise<{ ideas: number; signatures: number; stopped: boolean; finished: T | null }> {
  const done = { ideas: 0, signatures: 0 };
  for (;;) {
    const step = await inTransaction(
      db,
      async (tx) => {
        if (await stop(tx)) return null;
        const ideas = await tx.idea.findMany({ where: { organizationId, NOT: { authorCanonicalEmail: { startsWith: 'anonimizado:' } } }, take: BATCH, select: { id: true } });
        for (const { id } of ideas) await tx.idea.update({ where: { id }, data: { description: '', authorCanonicalEmail: anonymizedMarker('idea', id) } });
        const signatures =
          ideas.length < BATCH
            ? await tx.ideaSignatureAudit.findMany({ where: { idea: { organizationId }, NOT: { canonicalEmail: { startsWith: 'anonimizado:' } } }, take: BATCH - ideas.length, select: { id: true } })
            : [];
        for (const { id } of signatures) await tx.ideaSignatureAudit.update({ where: { id }, data: { canonicalEmail: anonymizedMarker('firma', id), userId: null, deviceId: null, ipSubnetHash: null } });
        // Cabía en este lote: no queda nada por limpiar y el cierre va aquí mismo, con la fila de la entidad aún bloqueada.
        const last = ideas.length + signatures.length < BATCH;
        return { ideas: ideas.length, signatures: signatures.length, finished: last ? { value: await finish(tx) } : null };
      },
      { timeout: 60_000 }
    );
    if (step === null) return { ...done, stopped: true, finished: null };
    done.ideas += step.ideas;
    done.signatures += step.signatures;
    if (step.finished) return { ...done, stopped: false, finished: step.finished.value };
  }
}

export async function closeOrganizationInTx(tx: Db, organizationId: string, now: Date): Promise<ClosureSummary> {
  // 1. Acceso.
  // El email y el móvil del alta son de quien dirigía («mientras ocupa el cargo», tabla §3.9): al darse de baja todos los cargos, se vacían; el email general también.
  await tx.organization.update({ where: { id: organizationId }, data: { archivedAt: now, publicIndexing: false, logoFileId: null, bannerFileId: null, contactPhone: null, contactEmail: null, generalEmail: null } });
  // Los servicios que KORUM le había pedido y seguían pendientes se retiran solos: ya no tiene panel para pagarlos (Sprint 5.20c4).
  await withdrawOpenServicesOnCloseInTx(tx, organizationId, now);
  const handovers = await tx.signerHandover.findMany({ where: { organizationId, status: { in: ['AWAITING_CONSENT', 'INVITED'] } }, select: { id: true, incomingUserId: true } });
  for (const handover of handovers) {
    await revokeHandoverInvitation(tx, handover.incomingUserId, organizationId, handover.id);
    await tx.signerHandover.update({ where: { id: handover.id }, data: { status: 'CANCELLED', closedAt: now } });
  }
  await revokePendingCosignerInvitations(tx, organizationId);
  await tx.doubleCheckChallenge.updateMany({ where: { organizationId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
  await tx.initiative.updateMany({ where: { organizationId, gatePinHash: { not: null } }, data: { gatePinHash: null, gatePinExpiresAt: null } });
  await tx.gateSession.updateMany({ where: { initiative: { organizationId }, revokedAt: null }, data: { revokedAt: now } });
  const volunteers = await tx.organizationMember.count({ where: { organizationId, role: 'GATEKEEPER' } });
  await tx.gateSession.updateMany({ where: { initiative: { organizationId }, deviceLabel: { not: null } }, data: { deviceLabel: null } });
  await tx.organizationMember.deleteMany({ where: { organizationId } });

  // 2. Lo que la entidad trataba como responsable. Las ideas y sus firmas ya se anonimizaron por lotes (`anonymizeEntityContent`); aquí, lo que cabe en bloque.
  const ideas = await tx.idea.count({ where: { organizationId } });
  await tx.ideaMessage.deleteMany({ where: { idea: { organizationId } } });
  await tx.idea.updateMany({ where: { organizationId, NOT: { description: '' } }, data: { description: '' } });
  // Solo las consultas de las familias **a la entidad**: las dirigidas a KORUM son de KORUM y siguen su plazo (pueden ser quejas sobre la propia entidad).
  await tx.supportMessage.deleteMany({ where: { ticket: { organizationId, fromOrganization: false, target: 'ORGANIZATION' } } });
  const { count: tickets } = await tx.supportTicket.updateMany({ where: { organizationId, fromOrganization: false, target: 'ORGANIZATION' }, data: { senderEmail: null, senderUserId: null, subject: '', message: '' } });

  await tx.initiative.updateMany({ where: { organizationId }, data: { coverFileId: null, beforeFileId: null, afterFileId: null } });
  await tx.sponsor.updateMany({ where: { organizationId }, data: { logoFileId: null, promo: '' } });
  const { count: images } = await tx.fileAsset.updateMany({ where: { organizationId, purpose: { in: [...IMAGE_PURPOSES] }, deletedAt: null }, data: { retainUntil: now } });

  // 4. Mi Hucha.
  const pledges = await tx.walletSubscription.findMany({ where: { organizationId, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } }, select: { id: true, paymentMethodTokenId: true } });
  if (pledges.length > 0) {
    await tx.walletSubscription.updateMany({ where: { id: { in: pledges.map((pledge) => pledge.id) } }, data: { status: 'CANCELLED', statusReason: 'ENTITY_CLOSED', statusChangedAt: now } });
    const tokens = [...new Set(pledges.map((pledge) => pledge.paymentMethodTokenId).filter((id): id is number => id !== null))];
    for (const tokenId of tokens) {
      const stillUsed = await tx.walletSubscription.count({ where: { paymentMethodTokenId: tokenId, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } } });
      if (stillUsed === 0) await tx.paymentMethodToken.updateMany({ where: { id: tokenId, revokedAt: null }, data: { revokedAt: now } });
    }
  }

  return { ideas, tickets, volunteers, images, pledges: pledges.length };
}
