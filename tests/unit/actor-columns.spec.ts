import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Sprint 5.11c (N45) · inventario de las columnas que guardan una cuenta («quién hizo algo» o «de quién es»), cada una con lo que se hace con ella al vencer su
 * plazo en la [tabla de plazos](../../docs/legal/tabla-de-plazos.md). Una columna nueva con una cuenta dentro hace fallar esta prueba hasta que se decide aquí su
 * tratamiento y se añade su fila a la tabla (Regla 04: el sprint que añade un dato personal añade su plazo).
 *
 * - `OWN_ACCOUNT`: un dato de la propia persona (su sesión, su consentimiento, su firma de una idea…), con el plazo de su fila, que también lo trata al suprimir
 *   la cuenta.
 * - `UNLINKED`: la fila se conserva y `DATA_RETENTION_PURGE` vacía la cuenta a su plazo (`src/core/privacy/retention-unlink.ts`).
 * - `DELETED_WITH_ROW`: la fila entera se borra a su plazo (o con la cuenta, si es de la propia persona), así que la cuenta se va con ella.
 * - `LIKE_SIGNATURES`: justificante de un movimiento de dinero o de una decisión sobre él, que la base no deja cambiar: sigue unido a la cuenta mientras exista y
 *   queda sin nadie detrás cuando se suprime (tabla §3.1, como las firmas y el libro mayor; decisión del promotor del 2026-12-13 para los de N45).
 * - `NOT_A_PERSON`: no guarda a una persona (el proceso que tiene una tarea o el punto por el que va un envío por lotes).
 */
type Treatment = 'OWN_ACCOUNT' | 'UNLINKED' | 'DELETED_WITH_ROW' | 'LIKE_SIGNATURES' | 'NOT_A_PERSON';

const INVENTORY: Record<string, Treatment> = {
  // Datos de la propia persona, con el plazo de su fila (§3.3 a §3.5, §3.9 y §3.11): se borran o se anonimizan con ella o al suprimir la cuenta.
  'Session.userId': 'OWN_ACCOUNT',
  'Account.userId': 'OWN_ACCOUNT',
  'TwoFactor.userId': 'OWN_ACCOUNT',
  'Passkey.userId': 'OWN_ACCOUNT',
  'DeviceAccount.userId': 'OWN_ACCOUNT',
  'ConsentRecord.userId': 'OWN_ACCOUNT',
  'PrivacyRequest.userId': 'OWN_ACCOUNT',
  'OutboxMessage.userId': 'OWN_ACCOUNT',
  'PaymentMethodToken.userId': 'OWN_ACCOUNT',
  'WalletSubscription.userId': 'OWN_ACCOUNT',
  'WalletTransaction.userId': 'OWN_ACCOUNT',
  'IdeaSignatureAudit.userId': 'OWN_ACCOUNT',
  'SupportTicket.senderUserId': 'OWN_ACCOUNT',
  'OrganizationMember.userId': 'OWN_ACCOUNT',
  // Lo que se borra entero con su plazo (§3.1, §3.5, §3.9 y §3.10).
  'DoubleCheckChallenge.signerUserId': 'DELETED_WITH_ROW',
  'PendingUpload.uploadedById': 'DELETED_WITH_ROW',
  'PlatformDirectMessage.sentById': 'DELETED_WITH_ROW',
  'WebhookEvent.reviewedById': 'DELETED_WITH_ROW',
  'WebhookEvent.reviewUndoneById': 'DELETED_WITH_ROW',
  'OrganizationSuspension.createdById': 'DELETED_WITH_ROW',
  'OrganizationSuspension.liftedById': 'DELETED_WITH_ROW',
  'SuspensionFundsDecision.decidedById': 'DELETED_WITH_ROW',
  'SuspensionFundRelease.decidedById': 'DELETED_WITH_ROW',
  'OrganizationExit.requestedById': 'DELETED_WITH_ROW',
  'OrganizationExit.cancelledById': 'DELETED_WITH_ROW',
  // La fila se conserva y la purga desvincula la cuenta (§3.1, §3.6, §3.7, §3.9 y §3.10).
  'AuditLog.actorUserId': 'UNLINKED',
  'SignerHandover.outgoingUserId': 'UNLINKED',
  'SignerHandover.incomingUserId': 'UNLINKED',
  'SignerHandover.proposedByUserId': 'UNLINKED',
  'ResizePoll.createdById': 'UNLINKED',
  'Contribution.userId': 'UNLINKED',
  'LegalAcceptance.userId': 'UNLINKED',
  'EventReschedule.createdById': 'UNLINKED',
  'KorumServiceRequest.createdById': 'UNLINKED',
  'KorumServiceRequest.withdrawnById': 'UNLINKED',
  'EntityDebtPayment.payerUserId': 'UNLINKED',
  // Ficheros y documentos del titular: su fichero se borra a su plazo y la fila que queda se desvincula (Sprint 5.11c).
  'FileAsset.uploadedById': 'UNLINKED',
  'KybDocument.uploadedById': 'UNLINKED',
  'KybDocument.holderUserId': 'UNLINKED',
  // Justificantes de dinero y de sus decisiones, que la base no deja cambiar (§3.1).
  'LedgerJournal.createdById': 'LIKE_SIGNATURES',
  'EscrowLedgerEntry.userId': 'LIKE_SIGNATURES',
  'EscrowPayout.requestedById': 'LIKE_SIGNATURES',
  'ActivityFundPayout.requestedById': 'LIKE_SIGNATURES',
  'DoubleCheckSignature.signerUserId': 'LIKE_SIGNATURES',
  'TariffAcceptance.acceptedById': 'LIKE_SIGNATURES',
  'InitiativeTextVersion.replacedById': 'LIKE_SIGNATURES',
  'ExemptCampaignReview.submittedById': 'LIKE_SIGNATURES',
  'ExemptCampaignReview.decidedById': 'LIKE_SIGNATURES',
  'ChargebackCase.resolvedById': 'LIKE_SIGNATURES',
  'ChargebackCaseReview.reviewedById': 'LIKE_SIGNATURES',
  'ChargebackCaseReview.returnedById': 'LIKE_SIGNATURES',
  'EntityDebtMovement.actorUserId': 'LIKE_SIGNATURES',
  // Sin persona.
  'Job.lockedBy': 'NOT_A_PERSON',
  'PrivacyPolicyNotice.cursorUserId': 'NOT_A_PERSON'
};

/** Retiradas en el Sprint 5.11c: nadie las leía y quién lo hizo ya está en la auditoría, con su plazo. No vuelven. */
const RETIRED = [
  'Initiative.gatewayCoveredById',
  'Initiative.closedEarlyById',
  'Initiative.selfBoostArmedById',
  'Organization.kybReviewedById',
  'Organization.debtFullDeductionById',
  'Organization.sponsorVatDeclaredById',
  'PlatformSetting.updatedById',
  'PlatformSecret.updatedById'
];

const schema = readFileSync('schema/schema.prisma', 'utf8');

/** Columnas de texto cuyo nombre dice que guardan una cuenta, más toda columna que apunta a `User`. */
function accountColumns(): string[] {
  const found = new Set<string>();
  let model: string | null = null;
  for (const line of schema.split('\n')) {
    const header = /^model (\w+) \{/.exec(line);
    if (header) {
      model = header[1] ?? null;
      continue;
    }
    if (line.startsWith('}')) {
      model = null;
      continue;
    }
    if (!model) continue;
    const named = /^\s+(\w+)\s+String(\?|\[\])?(\s|$)/.exec(line);
    if (named?.[1] && /(ById|UserId|userId|By)$/.test(named[1])) found.add(`${model}.${named[1]}`);
    const related = /^\s+\w+\s+User\??\s+@relation\(.*fields: \[(\w+)\]/.exec(line);
    if (related?.[1]) found.add(`${model}.${related[1]}`);
  }
  return [...found].sort();
}

describe('N45 · columnas que guardan una cuenta', () => {
  it('cada una tiene su tratamiento decidido, y el inventario no lista ninguna que ya no exista', () => {
    const columns = accountColumns();
    expect(columns.filter((column) => !(column in INVENTORY))).toEqual([]);
    expect(Object.keys(INVENTORY).filter((column) => !columns.includes(column))).toEqual([]);
  });

  it('las retiradas no vuelven al esquema', () => {
    const columns = accountColumns();
    expect(RETIRED.filter((column) => columns.includes(column))).toEqual([]);
    for (const column of RETIRED) expect(schema).not.toContain(column.split('.')[1]);
  });

  it('las que la purga desvincula aparecen vaciadas en sus pasos', () => {
    const purge = ['src/core/privacy/retention-unlink.ts'].map((path) => readFileSync(path, 'utf8')).join('\n');
    // La tabla (`db.<modelo>.`) y la columna vaciada (o con la marca de un relevo desvinculado) tienen que aparecer en los pasos.
    const unlinked = Object.entries(INVENTORY).filter(([, treatment]) => treatment === 'UNLINKED').map(([column]) => column.split('.') as [string, string]);
    const missing = unlinked.filter(([model, field]) => !purge.includes(`db.${model.charAt(0).toLowerCase()}${model.slice(1)}.`) || !new RegExp(`${field}: (null|'desvinculado)`).test(purge));
    expect(missing.map(([model, field]) => `${model}.${field}`)).toEqual([]);
  });
});
