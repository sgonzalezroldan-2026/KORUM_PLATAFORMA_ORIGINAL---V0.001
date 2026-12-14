import { alertOverduePrivacyRequests, eraseUnresponsiveAccounts, noticeInactiveAccounts, purgeExpiredFiles, retryCardDeletions } from '@/core/privacy/retention-accounts';
import {
  anonymizeOldIdeaSignatures,
  anonymizeOldResizeVotes,
  purgeErasedNonDeclarableDonorData,
  purgeExpiredDonorData,
  purgeExpiredModel182Filings,
  purgeExpiredPublicationRecords,
  purgeExpiredSessions,
  purgeExpiredWebhooks,
  purgeGateDeviceLabels,
  purgeOldGateReadings,
  purgeNetworkHashes,
  purgeOldIdeaChats,
  purgeOldNotifications,
  purgeResolvedSupportTickets,
  purgeStaleDevices,
  purgeSupersededConsents,
  purgeUnactivatedInvitees,
  purgeUnpaidSponsors
} from '@/core/privacy/retention-purge';
import {
  emptyOldIdeaDescriptions,
  purgeClosedEntityAcceptances,
  purgeClosedPrivacyRequests,
  purgeFinishedJobs,
  purgeOldDirectMessages,
  purgeOldEntityStanding,
  purgeResolvedOpsAlerts,
  purgeUnverifiedSignups
} from '@/core/privacy/retention-cleanup';
import { purgeInvoiceRecipients, purgeSponsorBilling, purgeSponsorContacts, retireExpiredSponsorLogos } from '@/core/privacy/retention-sponsors';
import { unlinkExpiredActors, unlinkExpiredAuditRows, unlinkExpiredContributions, unlinkExpiredHandovers, unlinkExpiredPollCreators, unlinkOldSecurityTraces } from '@/core/privacy/retention-unlink';
import { purgeStaleDirectUploads } from '@/services/storage/direct-upload.service';
import type { JobHandler } from '../job-types';

const MAX_CONSENT_ROUNDS = 50;

/**
 * `DATA_RETENTION_PURGE` (semanal, QA-PRIV02 y QA-LEG04): aplica la tabla de plazos (`docs/legal/tabla-de-plazos.md`, en el código `retention-policy.ts`). Cada paso
 * trata como mucho un lote; si alguno lo llena, la tarea devuelve `hasMore` y el procesador la vuelve a pasar en la misma llamada.
 * Nunca borra asientos, importes de aportaciones, facturas, firmas de liquidaciones ni la auditoría: de ellos solo anonimiza lo personal.
 *
 * **Cada paso es independiente:** si uno falla, los demás se ejecutan igual y al final la tarea falla con el primer error (reintento con
 * espera y, si persiste, alerta `JOB_FAILED`). La alerta de solicitudes RGPD fuera de plazo va la primera: es la que tiene plazo legal.
 */
export const dataRetentionPurgeHandler: JobHandler = async ({ db, now, batchSize, deadline, deps }) => {
  const detail: Record<string, number> = {};
  let processed = 0;
  let hasMore = false;
  let firstError: unknown = null;

  const step = async (name: string, run: () => Promise<number>, canFillBatch = true) => {
    try {
      const count = await run();
      detail[name] = count;
      processed += count;
      if (canFillBatch && count >= batchSize) hasMore = true;
    } catch (error) {
      detail[`${name}Failed`] = 1;
      firstError ??= error;
    }
  };

  await step('overduePrivacyRequests', () => alertOverduePrivacyRequests(db, now), false);
  await step('donorData', () => purgeExpiredDonorData(db, now, batchSize));
  await step('erasedDonorData', () => purgeErasedNonDeclarableDonorData(db, batchSize));
  await step('model182Filings', () => purgeExpiredModel182Filings(db, now, batchSize));
  await step('publicationRecords', () => purgeExpiredPublicationRecords(db, now, batchSize));
  await step('ideaSignatures', () => anonymizeOldIdeaSignatures(db, now, batchSize));
  await step('ideaChats', () => purgeOldIdeaChats(db, now, batchSize));
  await step('ideaDescriptions', () => emptyOldIdeaDescriptions(db, now, batchSize));
  await step('resizeVotes', () => anonymizeOldResizeVotes(db, now, batchSize));
  await step('supportTickets', () => purgeResolvedSupportTickets(db, now, batchSize));
  await step('gateDeviceLabels', () => purgeGateDeviceLabels(db, now, batchSize));
  await step('gateReadings', () => purgeOldGateReadings(db, now, batchSize));
  await step('devices', () => purgeStaleDevices(db, now, batchSize));
  await step('networkHashes', () => purgeNetworkHashes(db, now, batchSize));
  await step('notifications', () => purgeOldNotifications(db, now, batchSize));
  await step('webhooks', () => purgeExpiredWebhooks(db, now, batchSize));
  await step('sessions', () => purgeExpiredSessions(db, now, batchSize));
  await step('unpaidSponsors', () => purgeUnpaidSponsors(db, now, batchSize));
  // Sprint 5.16c (tabla de plazos §3.8, `L-039`): contacto y datos de facturación de los comercios cobrados.
  await step('sponsorContacts', () => purgeSponsorContacts(db, now, batchSize));
  await step('sponsorBilling', () => purgeSponsorBilling(db, now, batchSize));
  await step('sponsorLogos', () => retireExpiredSponsorLogos(db, now, batchSize));
  await step('invoiceRecipients', () => purgeInvoiceRecipients(db, now, batchSize));
  await step('unactivatedInvitees', () => purgeUnactivatedInvitees(db, now, batchSize));
  await step('unverifiedSignups', () => purgeUnverifiedSignups(db, now, batchSize));
  // Desvincular a la persona de lo que se conserva (Sprint 5.10b): rastros de seguridad a los 12 meses; el resto, a los 6 años desde el cierre del ejercicio.
  await step('securityTraces', () => unlinkOldSecurityTraces(db, now, batchSize));
  await step('auditRows', () => unlinkExpiredAuditRows(db, now, batchSize));
  await step('handovers', () => unlinkExpiredHandovers(db, now, batchSize));
  await step('pollCreators', () => unlinkExpiredPollCreators(db, now, batchSize));
  // Sprint 5.11c (N45): quién cambió la fecha de un evento, pidió o retiró un servicio de KORUM o pagó desde el panel.
  await step('actors', () => unlinkExpiredActors(db, now, batchSize));
  await step('accountContributions', () => unlinkExpiredContributions(db, now, batchSize));
  await step('privacyRequests', () => purgeClosedPrivacyRequests(db, now, batchSize));
  await step('opsAlerts', () => purgeResolvedOpsAlerts(db, now, batchSize));
  await step('directMessages', () => purgeOldDirectMessages(db, now, batchSize));
  // Sprint 5.10d (tabla de plazos §3.9, decisión 103): aceptaciones de una entidad cerrada y suspensiones y bajas, a los 6 años.
  await step('entityAcceptances', () => purgeClosedEntityAcceptances(db, now, batchSize));
  await step('entityStanding', () => purgeOldEntityStanding(db, now, batchSize));
  await step('jobs', () => purgeFinishedJobs(db, now, batchSize));
  await step(
    'consents',
    async () => {
      let deleted = 0;
      let cursor = 0;
      for (let round = 0; round < MAX_CONSENT_ROUNDS; round += 1) {
        const result = await purgeSupersededConsents(db, now, batchSize, cursor);
        deleted += result.deleted;
        cursor = result.lastId;
        if (result.scanned < batchSize) break;
        if (round === MAX_CONSENT_ROUNDS - 1 || (deadline !== undefined && Date.now() > deadline)) hasMore = true;
      }
      return deleted;
    },
    false
  );

  await step('inactivityNotices', () => noticeInactiveAccounts(db, now, batchSize));
  const erasureDeps = { paymentProvider: deps.paymentProvider, keyring: deps.keyring(), hmacSecret: deps.hmacSecret() };
  await step(
    'inactiveErased',
    async () => {
      const result = await eraseUnresponsiveAccounts(db, erasureDeps, now, batchSize, deadline);
      detail.inactiveReturned = result.returned;
      detail.inactiveFailed = result.failed;
      return result.erased;
    },
    false
  );
  await step(
    'cardsDeleted',
    async () => {
      const result = await retryCardDeletions(db, erasureDeps, now, batchSize);
      detail.cardsFailed = result.failed;
      return result.deleted;
    },
    false
  );
  // Lo que quedó en la zona de espera de la subida directa (Sprint 5.11b): permisos caducados hace más de un día, usados o no, y su objeto.
  await step('stagedUploads', async () => {
    const result = await purgeStaleDirectUploads(db, deps.storageProvider, now, batchSize);
    detail.stagedUploadsFailed = result.failed;
    return result.deleted;
  });
  await step(
    'filesDeleted',
    async () => {
      const result = await purgeExpiredFiles(db, deps.storageProvider, now, batchSize);
      detail.filesFailed = result.failed;
      return result.deleted;
    },
    false
  );

  if (firstError !== null) throw firstError;
  return { processed, hasMore, detail };
};
