-- Sprint 5.20c3c · Volver a revisar un contracargo cerrado (N35), avisos de PAYCOMET revisados a mano (N48), la liquidación de una campaña devuelta o cancelada
-- (N83, segunda parte), la cuenta de ingreso de una deuda por incumplimiento (N80) y el contracargo de un pago de deuda de una entidad cerrada (N87). Los tipos
-- nuevos están en `20261230090000_chargeback_review_types`.

-- 1 · Revisión de un contracargo cerrado que se reclamó a la entidad (N35). La pide la entidad por el buzón prioritario y la decide el Super-Admin, una sola vez
--     por caso y sin reabrirlo (el caso cerrado no cambia: lo vigila `chargeback_case_keep_history`). «Se mantiene» no mueve dinero. «A favor de la entidad»
--     perdona lo que quedaba de la deuda y le devuelve lo que ya había pagado de ella, por transferencia de KORUM a su cuenta verificada: el asiento
--     `CHARGEBACK_REVIEW` lo pasa a `ORG_REVIEW_RETURNS_PAYABLE`, y el Super-Admin marca la transferencia hecha con su segundo factor y su referencia (asiento
--     `CHARGEBACK_REVIEW_RETURN`). Si mientras tanto el banco de la entidad devuelve un pago de esa deuda, lo que KORUM aún tenía que devolver baja en lo mismo
--     (`returnOffsetCents`), porque la entidad ya lo recupera por el banco.
CREATE TYPE "ChargebackReviewOutcome" AS ENUM ('UPHELD', 'IN_FAVOR');

CREATE TABLE "ChargebackCaseReview" (
  "id" SERIAL NOT NULL,
  "caseId" INTEGER NOT NULL,
  "organizationId" TEXT NOT NULL,
  "debtId" INTEGER NOT NULL,
  "outcome" "ChargebackReviewOutcome" NOT NULL,
  "explanation" TEXT NOT NULL,
  "reviewedById" TEXT NOT NULL,
  "reviewedAt" TIMESTAMP(3) NOT NULL,
  "forgivenCents" INTEGER NOT NULL DEFAULT 0,
  "returnCents" INTEGER NOT NULL DEFAULT 0,
  "returnOffsetCents" INTEGER NOT NULL DEFAULT 0,
  "journalId" INTEGER,
  "returnedAt" TIMESTAMP(3),
  "returnedById" TEXT,
  "returnReference" TEXT,
  "returnJournalId" INTEGER,
  "notifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ChargebackCaseReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ChargebackCaseReview_amounts_check" CHECK ("forgivenCents" >= 0 AND "returnCents" >= 0 AND "returnOffsetCents" >= 0 AND "returnOffsetCents" <= "returnCents"),
  -- «Se mantiene» no mueve nada; «a favor» lleva su asiento si perdona o devuelve algo (sin nada que perdonar ni devolver, no hay asiento).
  CONSTRAINT "ChargebackCaseReview_outcome_check" CHECK (
       ("outcome" = 'UPHELD' AND "forgivenCents" = 0 AND "returnCents" = 0 AND "journalId" IS NULL)
    OR ("outcome" = 'IN_FAVOR' AND ("forgivenCents" + "returnCents" > 0) = ("journalId" IS NOT NULL))
  ),
  -- La transferencia hecha lleva su fecha, quién la marcó, su referencia y su asiento, todo a la vez.
  CONSTRAINT "ChargebackCaseReview_return_check" CHECK (
       ("returnedAt" IS NULL AND "returnedById" IS NULL AND "returnReference" IS NULL AND "returnJournalId" IS NULL)
    OR ("returnedAt" IS NOT NULL AND "returnedById" IS NOT NULL AND "returnReference" IS NOT NULL AND "returnJournalId" IS NOT NULL AND "outcome" = 'IN_FAVOR')
  ),
  CONSTRAINT "ChargebackCaseReview_reference_check" CHECK ("returnReference" IS NULL OR char_length("returnReference") BETWEEN 1 AND 64),
  CONSTRAINT "ChargebackCaseReview_explanation_check" CHECK (char_length("explanation") BETWEEN 1 AND 2000)
);

CREATE UNIQUE INDEX "ChargebackCaseReview_caseId_key" ON "ChargebackCaseReview"("caseId");
CREATE UNIQUE INDEX "ChargebackCaseReview_debtId_key" ON "ChargebackCaseReview"("debtId");
CREATE UNIQUE INDEX "ChargebackCaseReview_journalId_key" ON "ChargebackCaseReview"("journalId");
CREATE UNIQUE INDEX "ChargebackCaseReview_returnJournalId_key" ON "ChargebackCaseReview"("returnJournalId");
CREATE INDEX "ChargebackCaseReview_organizationId_idx" ON "ChargebackCaseReview"("organizationId");
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ChargebackCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "EntityDebt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_returnJournalId_fkey" FOREIGN KEY ("returnJournalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- La revisión es de un caso que se reclamó a la entidad, con su deuda, de una entidad que no está cerrada (una cerrada se revisa fuera de la plataforma, con la
-- copia bloqueada). Su asiento lleva lo que perdona y lo que se devuelve; ya escrita, solo cambian lo que el banco devuelve antes de la transferencia, la
-- transferencia (una vez, por lo que queda) y la fecha del aviso. No se borra.
CREATE OR REPLACE FUNCTION "chargeback_case_review_guard"() RETURNS trigger AS $$
DECLARE
  losses BIGINT;
  owed BIGINT;
  paid_back BIGINT;
  pending INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una revisión de un contracargo no se borra (ChargebackCaseReview %).', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
         SELECT 1 FROM "ChargebackCase" k WHERE k."id" = NEW."caseId" AND k."organizationId" = NEW."organizationId" AND k."status" = 'RESOLVED' AND k."outcome" = 'CLAIMED_FROM_ENTITY'
       ) THEN
      RAISE EXCEPTION 'Solo se revisa un caso cerrado que se reclamó a la entidad (ChargebackCase %).', NEW."caseId";
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "EntityDebt" d WHERE d."id" = NEW."debtId" AND d."chargebackCaseId" = NEW."caseId" AND d."organizationId" = NEW."organizationId" AND d."origin" = 'CHARGEBACK_CLAIM') THEN
      RAISE EXCEPTION 'La deuda % no es la del caso %.', NEW."debtId", NEW."caseId";
    END IF;
    IF EXISTS (SELECT 1 FROM "Organization" o WHERE o."id" = NEW."organizationId" AND o."archivedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'KORUM_ENTITY_CLOSED: una entidad ya cerrada se revisa fuera de la plataforma (Organization %)', NEW."organizationId" USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."returnOffsetCents" <> 0 OR NEW."returnedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'Una revisión nace sin nada devuelto.';
    END IF;
    IF NEW."journalId" IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM "LedgerJournal" j WHERE j."id" = NEW."journalId" AND j."kind" = 'CHARGEBACK_REVIEW' AND j."organizationId" = NEW."organizationId") THEN
        RAISE EXCEPTION 'El asiento % no es el de una revisión de esta entidad.', NEW."journalId";
      END IF;
      SELECT COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" = 'CHARGEBACK_LOSSES'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'ORG_CLAIMS_RECEIVABLE'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'ORG_REVIEW_RETURNS_PAYABLE'), 0)
        INTO losses, owed, paid_back FROM "EscrowLedgerEntry" e WHERE e."journalId" = NEW."journalId";
      IF losses <> NEW."forgivenCents" + NEW."returnCents" OR owed <> NEW."forgivenCents" OR paid_back <> NEW."returnCents" THEN
        RAISE EXCEPTION 'El asiento de la revisión no coincide con lo que perdona y lo que devuelve (LedgerJournal %).', NEW."journalId";
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."caseId" IS DISTINCT FROM OLD."caseId" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."debtId" IS DISTINCT FROM OLD."debtId"
     OR NEW."outcome" IS DISTINCT FROM OLD."outcome" OR NEW."explanation" IS DISTINCT FROM OLD."explanation" OR NEW."reviewedById" IS DISTINCT FROM OLD."reviewedById"
     OR NEW."reviewedAt" IS DISTINCT FROM OLD."reviewedAt" OR NEW."forgivenCents" IS DISTINCT FROM OLD."forgivenCents" OR NEW."returnCents" IS DISTINCT FROM OLD."returnCents"
     OR NEW."journalId" IS DISTINCT FROM OLD."journalId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR (OLD."notifiedAt" IS NOT NULL AND NEW."notifiedAt" IS DISTINCT FROM OLD."notifiedAt") THEN
    RAISE EXCEPTION 'La revisión % no se edita.', OLD."id";
  END IF;
  IF OLD."returnedAt" IS NOT NULL AND (
       NEW."returnedAt" IS DISTINCT FROM OLD."returnedAt" OR NEW."returnedById" IS DISTINCT FROM OLD."returnedById" OR NEW."returnReference" IS DISTINCT FROM OLD."returnReference"
    OR NEW."returnJournalId" IS DISTINCT FROM OLD."returnJournalId" OR NEW."returnOffsetCents" IS DISTINCT FROM OLD."returnOffsetCents"
  ) THEN
    RAISE EXCEPTION 'La devolución de la revisión % ya se transfirió.', OLD."id";
  END IF;
  IF NEW."returnOffsetCents" < OLD."returnOffsetCents" THEN
    RAISE EXCEPTION 'Lo que el banco devolvió a la entidad en la revisión % no baja.', OLD."id";
  END IF;
  IF OLD."returnedAt" IS NULL AND NEW."returnedAt" IS NOT NULL THEN
    IF NEW."returnOffsetCents" IS DISTINCT FROM OLD."returnOffsetCents" THEN
      RAISE EXCEPTION 'La transferencia de la revisión % no cambia a la vez lo que devolvió el banco.', OLD."id";
    END IF;
    pending := OLD."returnCents" - OLD."returnOffsetCents";
    IF pending <= 0 THEN
      RAISE EXCEPTION 'A la entidad no le queda nada por devolver en la revisión %.', OLD."id";
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "LedgerJournal" j WHERE j."id" = NEW."returnJournalId" AND j."kind" = 'CHARGEBACK_REVIEW_RETURN' AND j."organizationId" = NEW."organizationId") THEN
      RAISE EXCEPTION 'El asiento % no es el de la transferencia de esta revisión.', NEW."returnJournalId";
    END IF;
    SELECT COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" = 'ORG_REVIEW_RETURNS_PAYABLE'), 0) INTO paid_back FROM "EscrowLedgerEntry" e WHERE e."journalId" = NEW."returnJournalId";
    IF paid_back <> pending THEN
      RAISE EXCEPTION 'La transferencia de la revisión % no es por lo que quedaba por devolver.', OLD."id";
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ChargebackCaseReview_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ChargebackCaseReview" FOR EACH ROW EXECUTE FUNCTION "chargeback_case_review_guard"();

-- 2 · Avisos de PAYCOMET revisados a mano (N48): el Super-Admin, con su segundo factor y una explicación, da por revisado un aviso que no se podrá asentar nunca.
--     Revisado, no se vuelve a procesar ni a contar como atascado, y ya no cambia.
ALTER TABLE "WebhookEvent" ADD COLUMN "reviewedAt" TIMESTAMP(3), ADD COLUMN "reviewedById" TEXT, ADD COLUMN "reviewNote" TEXT;
ALTER TABLE "WebhookEvent" ADD CONSTRAINT "WebhookEvent_review_check" CHECK (
     ("status" = 'REVIEWED' AND "reviewedAt" IS NOT NULL AND "reviewedById" IS NOT NULL AND "reviewNote" IS NOT NULL AND char_length("reviewNote") BETWEEN 1 AND 2000)
  OR ("status" <> 'REVIEWED' AND "reviewedAt" IS NULL AND "reviewedById" IS NULL AND "reviewNote" IS NULL)
);

CREATE OR REPLACE FUNCTION "webhook_event_reviewed_final"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'REVIEWED' AND ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
    RAISE EXCEPTION 'Un aviso revisado a mano ya no cambia (WebhookEvent %).', OLD."id";
  END IF;
  IF NEW."status" = 'REVIEWED' AND OLD."status" NOT IN ('RECEIVED', 'FAILED', 'REVIEWED') THEN
    RAISE EXCEPTION 'Solo se revisa a mano un aviso sin asentar (WebhookEvent %).', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "WebhookEvent_reviewed_final" BEFORE UPDATE ON "WebhookEvent" FOR EACH ROW EXECUTE FUNCTION "webhook_event_reviewed_final"();

-- 2b · Avisos de devolución repetidos (N67): el pedido de cada aviso verificado, para encontrar sin recorrer la tabla (los avisos válidos se guardan 6 años) los
--      avisos anteriores del mismo pedido. Un segundo aviso de devolución, distinto del primero, por el mismo importe de un pedido ya devuelto no se asienta: abre
--      una alerta para revisarlo a mano. Los avisos ya guardados lo toman de su contenido.
ALTER TABLE "WebhookEvent" ADD COLUMN "paycometOrder" TEXT;
UPDATE "WebhookEvent" SET "paycometOrder" = "payloadJson"->>'Order' WHERE "signatureValid" AND jsonb_typeof("payloadJson") = 'object' AND jsonb_typeof("payloadJson"->'Order') = 'string';
CREATE INDEX "WebhookEvent_paycometOrder_idx" ON "WebhookEvent"("paycometOrder");

-- 3 · La liquidación de una campaña que espera firmas se anula cuando la campaña se devuelve o se cancela (N83, segunda parte), como ya se anulaba la del Fondo.
--     La anula la propia base al cambiar el estado de la campaña, venga de donde venga ese cambio, con sus enlaces de firma y sus emails sin enviar, y lo
--     anota en la auditoría. Anulada, no cambia nunca más (la guarda de abajo).
ALTER TABLE "EscrowPayout" ADD COLUMN "cancelledAt" TIMESTAMP(3), ADD COLUMN "cancelReason" TEXT;
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_cancel_check" CHECK (
     ("status" = 'CANCELLED' AND "cancelledAt" IS NOT NULL AND "cancelReason" IN ('CAMPAIGN_REFUNDED', 'CAMPAIGN_CANCELLED'))
  OR ("status" <> 'CANCELLED' AND "cancelledAt" IS NULL AND "cancelReason" IS NULL)
);

CREATE OR REPLACE FUNCTION "escrow_payout_keep_history"() RETURNS trigger AS $$
DECLARE
  probe "EscrowPayout";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una liquidación no se borra (EscrowPayout %).', OLD."id";
  END IF;
  -- Una escritura que no cambia nada es el bloqueo de la fila (firmar, aprobar): siempre se permite. Tampoco se impide volver a cifrar el IBAN y el
  -- CIF con la clave nueva (rotación), también en una liquidación ya hecha: su huella, que es lo firmado, no cambia.
  probe := NEW;
  probe."beneficiaryIbanEnc" := OLD."beneficiaryIbanEnc";
  probe."providerCifEnc" := OLD."providerCifEnc";
  probe."beneficiaryKeyVersion" := OLD."beneficiaryKeyVersion";
  IF ROW(probe.*) IS NOT DISTINCT FROM ROW(OLD.*) THEN
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR OLD."status" IN ('EXECUTED', 'CANCELLED')
     OR (OLD."destinationSplitId" IS NOT NULL AND NEW."destinationSplitId" IS DISTINCT FROM OLD."destinationSplitId") THEN
    RAISE EXCEPTION 'La liquidación % ya no se puede cambiar.', OLD."id";
  END IF;
  IF OLD."status" <> 'PENDING_DOUBLE_CHECK' AND (
       NEW."netPaidCents" IS DISTINCT FROM OLD."netPaidCents" OR NEW."korumFeeSettledCents" IS DISTINCT FROM OLD."korumFeeSettledCents"
    OR NEW."destinationType" IS DISTINCT FROM OLD."destinationType" OR NEW."beneficiaryName" IS DISTINCT FROM OLD."beneficiaryName"
    OR NEW."beneficiaryDigest" IS DISTINCT FROM OLD."beneficiaryDigest" OR NEW."beneficiaryIbanLast4" IS DISTINCT FROM OLD."beneficiaryIbanLast4"
    OR NEW."beneficiaryIbanBank" IS DISTINCT FROM OLD."beneficiaryIbanBank"
    OR NEW."providerInvoiceFileId" IS DISTINCT FROM OLD."providerInvoiceFileId" OR NEW."requestedById" IS DISTINCT FROM OLD."requestedById"
    OR NEW."purposeConfirmedAt" IS DISTINCT FROM OLD."purposeConfirmedAt" OR NEW."autoDeliveredAt" IS DISTINCT FROM OLD."autoDeliveredAt"
    OR NEW."closedByChargeAt" IS DISTINCT FROM OLD."closedByChargeAt"
    OR NEW."debtCollectedCents" IS DISTINCT FROM OLD."debtCollectedCents" OR NEW."closedByDebtAt" IS DISTINCT FROM OLD."closedByDebtAt"
  ) THEN
    RAISE EXCEPTION 'Lo firmado de la liquidación % ya no se puede cambiar.', OLD."id";
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED')
    OR (OLD."status" = 'APPROVED' AND NEW."status" = 'PROCESSING')
    OR (OLD."status" = 'PROCESSING' AND NEW."status" IN ('FAILED', 'EXECUTED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" IN ('PROCESSING', 'EXECUTED'))
    OR (OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'CANCELLED')
  ) THEN
    RAISE EXCEPTION 'La liquidación % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  -- La anulación (N83, segunda parte): solo de una liquidación que espera firmas y cuya campaña se devuelve o se cancela, con su fecha y su motivo, y sin
  -- cambiar nada más de lo firmado. Anulada, ya no cambia (arriba).
  IF NEW."status" = 'CANCELLED' OR NEW."cancelledAt" IS DISTINCT FROM OLD."cancelledAt" OR NEW."cancelReason" IS DISTINCT FROM OLD."cancelReason" THEN
    IF NOT (OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'CANCELLED') THEN
      RAISE EXCEPTION 'La liquidación % solo se anula cuando espera firmas.', OLD."id";
    END IF;
    probe := NEW;
    probe."status" := OLD."status";
    probe."cancelledAt" := OLD."cancelledAt";
    probe."cancelReason" := OLD."cancelReason";
    probe."updatedAt" := OLD."updatedAt";
    IF ROW(probe.*) IS DISTINCT FROM ROW(OLD.*) THEN
      RAISE EXCEPTION 'Al anular la liquidación % no cambia nada más.', OLD."id";
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "Initiative" i WHERE i."id" = NEW."initiativeId" AND i."status" IN ('REFUNDING', 'CANCELLED')) THEN
      RAISE EXCEPTION 'La liquidación % solo se anula con su campaña devuelta o cancelada.', OLD."id";
    END IF;
  END IF;
  -- La marca de la entrega automática solo se pone en el mismo cambio que la aprueba: ni antes (una liquidación que espera firmas no la lleva) ni se quita.
  IF NEW."autoDeliveredAt" IS DISTINCT FROM OLD."autoDeliveredAt"
     AND NOT (OLD."autoDeliveredAt" IS NULL AND OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED') THEN
    RAISE EXCEPTION 'La marca de entrega automática de la liquidación % solo se pone al aprobarla.', OLD."id";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."destinationType" <> 'ORGANIZATION' THEN
    RAISE EXCEPTION 'La liquidación % solo se aprueba hacia la cuenta de la entidad.', OLD."id";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."purposeConfirmedAt" IS NULL AND NEW."autoDeliveredAt" IS NULL
     AND NEW."closedByChargeAt" IS NULL AND NEW."closedByDebtAt" IS NULL THEN
    RAISE EXCEPTION 'La liquidación % no se aprueba sin la confirmación del destino del dinero.', OLD."id";
  END IF;
  -- Una venta cerrada por el cargo (decisión 184) no entrega nada: se aprueba sin confirmación solo con neto 0 y con el cargo que se descuenta de ella.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."closedByChargeAt" IS NOT NULL AND (
       NEW."netPaidCents" <> 0
    OR NOT EXISTS (SELECT 1 FROM "EntityRefundCharge" c WHERE c."payoutId" = NEW."id" AND c."initiativeId" = NEW."initiativeId" AND c."totalCents" > 0)
  ) THEN
    RAISE EXCEPTION 'La liquidación % no se cierra por el cargo: le queda dinero para la entidad o no tiene su cargo.', OLD."id";
  END IF;
  -- Una liquidación que la deuda se lleva entera (decisión 191) tampoco entrega nada: neto 0 y todo lo que queda va a la deuda de la entidad.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."closedByDebtAt" IS NOT NULL AND (NEW."netPaidCents" <> 0 OR NEW."debtCollectedCents" <= 0) THEN
    RAISE EXCEPTION 'La liquidación % no se cierra por la deuda: le queda dinero para la entidad o no descuenta nada.', OLD."id";
  END IF;
  -- La fecha de la entrega automática es la de su aprobación y no puede estar en el futuro: la base la contrasta con su propio reloj.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."autoDeliveredAt" IS NOT NULL AND (
       NEW."autoDeliveredAt" IS DISTINCT FROM NEW."approvedAt"
    OR NEW."autoDeliveredAt" > (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '5 minutes'
  ) THEN
    RAISE EXCEPTION 'La entrega automática de la liquidación % lleva una fecha que no es la de su aprobación o que aún no ha llegado.', OLD."id";
  END IF;
  -- Sin firmas solo sale el dinero cuando el plazo de PAYCOMET está a punto de vencer: tiene que haber un cobro de la campaña, o de un comercio llevado a
  -- ella, con 85 días o más en la fecha de la entrega. No cuenta el cobro de un comercio cuyo dinero ya salió entero de esta campaña.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."autoDeliveredAt" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "Contribution" c
        WHERE c."status" = 'COMPLETED' AND c."createdAt" <= NEW."autoDeliveredAt" - INTERVAL '85 days'
          AND ((c."initiativeId" = NEW."initiativeId"
                AND NOT EXISTS (SELECT 1 FROM "Sponsor" s WHERE s."id" = c."sponsorId" AND s."reassignedCents" >= s."amountCents"))
               OR EXISTS (SELECT 1 FROM "SponsorAllocation" a WHERE a."contributionId" = c."id" AND a."initiativeId" = NEW."initiativeId" AND a."withdrawnAt" IS NULL))
  ) THEN
    RAISE EXCEPTION 'La liquidación % no admite la entrega automática: ningún cobro suyo ha llegado al día 85.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "initiative_cancel_pending_payout"() RETURNS trigger AS $$
DECLARE
  v_payout INTEGER;
  v_reason TEXT := CASE NEW."status" WHEN 'REFUNDING' THEN 'CAMPAIGN_REFUNDED' ELSE 'CAMPAIGN_CANCELLED' END;
  v_at TIMESTAMP(3) := statement_timestamp() AT TIME ZONE 'UTC';
BEGIN
  UPDATE "EscrowPayout" SET "status" = 'CANCELLED', "cancelledAt" = v_at, "cancelReason" = v_reason
   WHERE "initiativeId" = NEW."id" AND "status" = 'PENDING_DOUBLE_CHECK'
  RETURNING "id" INTO v_payout;
  IF v_payout IS NULL THEN
    RETURN NULL;
  END IF;
  -- Los enlaces de firma abiertos dejan de valer y sus emails, si aún no han salido, no salen (como `revokeOpenChallenges`).
  UPDATE "OutboxMessage" o SET "status" = 'CANCELLED', "payloadJson" = '{}'::jsonb
    FROM "DoubleCheckChallenge" c
   WHERE c."payoutId" = v_payout AND c."consumedAt" IS NULL AND c."revokedAt" IS NULL
     AND o."idempotencyKey" = 'doubleCheck.pending:' || c."id" AND o."status" IN ('PENDING', 'SENDING', 'FAILED');
  UPDATE "DoubleCheckChallenge" SET "revokedAt" = v_at WHERE "payoutId" = v_payout AND "consumedAt" IS NULL AND "revokedAt" IS NULL;
  INSERT INTO "AuditLog" ("occurredAt", "actorType", "organizationId", "action", "targetType", "targetId", "metadataJson")
  VALUES (v_at, 'SYSTEM', NEW."organizationId", 'payout.cancelled', 'EscrowPayout', v_payout::TEXT, jsonb_build_object('initiativeId', NEW."id", 'reason', v_reason));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Initiative_cancel_pending_payout" AFTER UPDATE OF "status" ON "Initiative" FOR EACH ROW
  WHEN (NEW."status" IN ('REFUNDING', 'CANCELLED') AND OLD."status" IS DISTINCT FROM NEW."status")
  EXECUTE FUNCTION "initiative_cancel_pending_payout"();

-- 4 · La deuda por incumplimiento, con la cuenta de ingreso de su tipo (N80): la misma guarda de `20261228090100_entity_breach_debts`, con esa comprobación.
CREATE OR REPLACE FUNCTION "entity_debt_guard"() RETURNS trigger AS $$
DECLARE
  moved INTEGER;
  owed INTEGER;
  bracket BIGINT;
  vat BIGINT;
  penalty BIGINT;
  other BIGINT;
  other_debit BIGINT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una deuda no se borra (EntityDebt %).', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."origin" = 'REFUND_CHARGE' AND NOT EXISTS (
         SELECT 1 FROM "EntityRefundCharge" c WHERE c."id" = NEW."entityRefundChargeId" AND c."organizationId" = NEW."organizationId" AND c."initiativeId" = NEW."initiativeId" AND c."debtCents" = NEW."originalCents"
       ) THEN
      RAISE EXCEPTION 'La deuda no coincide con la deuda de su cargo (EntityRefundCharge %).', NEW."entityRefundChargeId";
    END IF;
    IF NEW."origin" = 'CHARGEBACK_CLAIM' AND NOT EXISTS (
         SELECT 1 FROM "ChargebackCase" k WHERE k."id" = NEW."chargebackCaseId" AND k."organizationId" = NEW."organizationId" AND k."initiativeId" = NEW."initiativeId"
            AND k."outcome" = 'CLAIMED_FROM_ENTITY' AND k."claimedCents" = NEW."originalCents"
       ) THEN
      RAISE EXCEPTION 'La deuda no coincide con lo reclamado en su caso (ChargebackCase %).', NEW."chargebackCaseId";
    END IF;
    IF NEW."origin" = 'BREACH' THEN
      IF NOT EXISTS (
           SELECT 1 FROM "LedgerJournal" j WHERE j."id" = NEW."breachJournalId" AND j."kind" = 'ENTITY_BREACH_DEBT' AND j."organizationId" = NEW."organizationId" AND j."initiativeId" = NEW."initiativeId"
         ) THEN
        RAISE EXCEPTION 'La deuda por incumplimiento no es de su asiento (LedgerJournal %).', NEW."breachJournalId";
      END IF;
      SELECT COALESCE(SUM(e."amountCents"), 0) INTO owed FROM "EscrowLedgerEntry" e
        WHERE e."journalId" = NEW."breachJournalId" AND e."account" = 'ORG_BREACH_RECEIVABLE' AND e."direction" = 'DEBIT' AND e."organizationId" = NEW."organizationId";
      IF owed <> NEW."originalCents" THEN
        RAISE EXCEPTION 'La deuda por incumplimiento no coincide con lo que la entidad debe en su asiento (LedgerJournal %).', NEW."breachJournalId";
      END IF;
      -- La cuenta de ingreso de cada tipo (N80, decisión 214): la comisión que correspondía, a la comisión por tramos con su cuota de IVA dentro (21/121, como
      -- `splitVatIncluded`); la penalización, a su cuenta y sin IVA. Ese asiento no carga ni abona nada más.
      SELECT COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'KORUM_REVENUE_BRACKET'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'TAX_PAYABLE_VAT'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'KORUM_REVENUE_PENALTY'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" NOT IN ('KORUM_REVENUE_BRACKET', 'TAX_PAYABLE_VAT', 'KORUM_REVENUE_PENALTY')), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" <> 'ORG_BREACH_RECEIVABLE'), 0)
        INTO bracket, vat, penalty, other, other_debit
        FROM "EscrowLedgerEntry" e WHERE e."journalId" = NEW."breachJournalId";
      IF other <> 0 OR other_debit <> 0
         OR (NEW."breachKind" = 'COMMISSION' AND (bracket + vat <> NEW."originalCents" OR vat <> (NEW."originalCents"::BIGINT * 42 + 121) / 242 OR penalty <> 0))
         OR (NEW."breachKind" = 'PENALTY' AND (penalty <> NEW."originalCents" OR bracket <> 0 OR vat <> 0))
         OR NEW."breachKind" IS NULL THEN
        RAISE EXCEPTION 'El asiento de la deuda por incumplimiento no lleva la cuenta de ingreso de su tipo (LedgerJournal %).', NEW."breachJournalId";
      END IF;
      IF NEW."breachReason" = 'EXEMPT_PURPOSE_MISUSE' AND NOT EXISTS (
           SELECT 1 FROM "Initiative" i WHERE i."id" = NEW."initiativeId" AND i."organizationId" = NEW."organizationId" AND i."exemptPurposeType" IS NOT NULL
         ) THEN
        RAISE EXCEPTION 'La iniciativa % no es una campaña al 0 %% con su destino declarado.', NEW."initiativeId";
      END IF;
    END IF;
    NEW."outstandingCents" := NEW."originalCents";
    NEW."originalDueAt" := NEW."dueAt";
    NEW."settledAt" := NULL;
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."origin" IS DISTINCT FROM OLD."origin"
     OR NEW."entityRefundChargeId" IS DISTINCT FROM OLD."entityRefundChargeId" OR NEW."chargebackCaseId" IS DISTINCT FROM OLD."chargebackCaseId"
     OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."originalCents" IS DISTINCT FROM OLD."originalCents"
     OR NEW."noticeAt" IS DISTINCT FROM OLD."noticeAt" OR NEW."originalDueAt" IS DISTINCT FROM OLD."originalDueAt"
     OR NEW."originalFullCollectionAt" IS DISTINCT FROM OLD."originalFullCollectionAt" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."breachKind" IS DISTINCT FROM OLD."breachKind" OR NEW."breachReason" IS DISTINCT FROM OLD."breachReason"
     OR NEW."breachExplanation" IS DISTINCT FROM OLD."breachExplanation" OR NEW."breachJournalId" IS DISTINCT FROM OLD."breachJournalId"
     OR NEW."breachCapCents" IS DISTINCT FROM OLD."breachCapCents" THEN
    RAISE EXCEPTION 'La deuda % no se edita: se baja con un movimiento.', OLD."id";
  END IF;
  IF NEW."dueAt" < OLD."dueAt" THEN
    RAISE EXCEPTION 'El plazo de la deuda % solo se puede ampliar.', OLD."id";
  END IF;
  SELECT COALESCE(SUM(CASE WHEN m."kind" = 'PANEL_PAYMENT_REVERSED' THEN -m."amountCents" ELSE m."amountCents" END), 0) INTO moved FROM "EntityDebtMovement" m WHERE m."debtId" = OLD."id";
  NEW."outstandingCents" := OLD."originalCents" - moved;
  IF NEW."outstandingCents" = 0 THEN
    NEW."settledAt" := COALESCE(OLD."settledAt", statement_timestamp() AT TIME ZONE 'UTC');
  ELSE
    NEW."settledAt" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 5 · Con la entidad ya cerrada, el contracargo de un pago de deuda no revive la deuda (decisión 217, N87): todo lo pierde KORUM. La aplicación ya no lo
--     escribe; la base tampoco lo deja. Con el mismo bloqueo de la fila de la entidad que su cierre (como `entity_debt_open_entity`).
CREATE OR REPLACE FUNCTION "entity_debt_movement_open_entity"() RETURNS trigger AS $$
DECLARE
  closed_at TIMESTAMP(3);
BEGIN
  SELECT "archivedAt" INTO closed_at FROM "Organization" WHERE "id" = NEW."organizationId" FOR NO KEY UPDATE;
  IF closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'KORUM_ENTITY_CLOSED: la deuda de una entidad ya cerrada no vuelve a subir (Organization %)', NEW."organizationId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtMovement_open_entity" BEFORE INSERT ON "EntityDebtMovement" FOR EACH ROW
  WHEN (NEW."kind" = 'PANEL_PAYMENT_REVERSED')
  EXECUTE FUNCTION "entity_debt_movement_open_entity"();

-- `search_path` fijo, con pg_temp al final, en las funciones nuevas y en las redefinidas (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde, y leen
-- otras tablas: no deben depender del de la conexión ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['chargeback_case_review_guard()', 'webhook_event_reviewed_final()', 'escrow_payout_keep_history()', 'initiative_cancel_pending_payout()', 'entity_debt_guard()', 'entity_debt_movement_open_entity()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
