-- Sprint 5.20c3d · Quién asume un contracargo perdido (decisión 224), la comisión de PAYCOMET que paga la entidad (decisiones 225 y 231), la revisión ligada al
-- mensaje del buzón prioritario y sus adjuntos (decisión 226) y deshacer la revisión de un aviso de PAYCOMET (decisión 228). Los tipos nuevos están en
-- `20261231090000_chargeback_loss_types`. Los casos ya cerrados no cambian: las reglas nuevas se exigen al cerrar un caso desde ahora.

-- 1 · El cierre de un caso. «Lo asume KORUM» lleva su motivo (decisión 224) y reclamarlo a la entidad, la tasa de PAYCOMET del caso con su IVA encima (decisión
--     225: `round(tasa × 21 / 100)`, como `vatOnTopOf`). Las dos cosas solo en su cierre.
ALTER TABLE "ChargebackCase" ADD COLUMN "korumReason" "ChargebackKorumReason", ADD COLUMN "claimFeeCents" INTEGER, ADD COLUMN "claimFeeVatCents" INTEGER;
ALTER TABLE "ChargebackCase" ADD CONSTRAINT "ChargebackCase_korum_reason_check" CHECK ("korumReason" IS NULL OR "outcome" IS NOT DISTINCT FROM 'ASSUMED_BY_KORUM');
ALTER TABLE "ChargebackCase" ADD CONSTRAINT "ChargebackCase_claim_fee_check" CHECK (
     ("claimFeeCents" IS NULL AND "claimFeeVatCents" IS NULL)
  OR ("outcome" IS NOT DISTINCT FROM 'CLAIMED_FROM_ENTITY' AND "claimFeeCents" IS NOT NULL AND "claimFeeVatCents" IS NOT NULL AND "claimFeeCents" = "feeCents" AND "claimFeeVatCents" = ("feeCents" * 21 + 50) / 100)
);

-- Un caso es dinero: no se borra, sus cifras y su origen no cambian, solo se cierra una vez y cerrado ya no cambia nada. Desde el Sprint 5.20c3d, al cerrarlo:
-- «lo asume KORUM» con un motivo que encaja (un fallo de KORUM siempre; «nada llegó a la entidad» solo si nada se le puede reclamar; «entidad cerrada» solo si
-- algo le llegó y está cerrada) y reclamarlo con la tasa de PAYCOMET del caso.
CREATE OR REPLACE FUNCTION "chargeback_case_keep_history"() RETURNS trigger AS $$
DECLARE
  closed BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Un caso de contracargo no se borra.' USING ERRCODE = 'check_violation';
  END IF;
  -- Un caso nace siempre abierto: se cierra después, con su asiento y su auditoría.
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'Un caso de contracargo nace abierto.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.*) IS NOT DISTINCT FROM ROW(OLD.*) THEN
    RETURN NEW;
  END IF;
  IF NEW."contributionId" <> OLD."contributionId" OR NEW."organizationId" <> OLD."organizationId" OR NEW."initiativeId" <> OLD."initiativeId"
     OR NEW."kind" <> OLD."kind" OR NEW."chargedCents" <> OLD."chargedCents" OR NEW."amountCents" <> OLD."amountCents" OR NEW."claimableCents" <> OLD."claimableCents"
     OR NEW."fromEscrow" <> OLD."fromEscrow" OR NEW."feeCents" <> OLD."feeCents" OR NEW."chargedAt" <> OLD."chargedAt" OR NEW."openedAt" <> OLD."openedAt"
     OR (OLD."entityAskedAt" IS NOT NULL AND NEW."entityAskedAt" IS DISTINCT FROM OLD."entityAskedAt") OR OLD."status" = 'RESOLVED' THEN
    RAISE EXCEPTION 'El caso de contracargo % ya no se puede cambiar.', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'RESOLVED' THEN
    IF NEW."outcome" = 'ASSUMED_BY_KORUM' THEN
      SELECT o."archivedAt" IS NOT NULL INTO closed FROM "Organization" o WHERE o."id" = NEW."organizationId";
      IF NEW."korumReason" IS NULL
         OR (NEW."korumReason" = 'NOTHING_REACHED_ENTITY' AND NEW."kind" <> 'ALREADY_REFUNDED' AND NEW."claimableCents" > 0)
         OR (NEW."korumReason" = 'ENTITY_CLOSED' AND NOT (closed AND NEW."kind" = 'SETTLED' AND NEW."claimableCents" > 0)) THEN
        RAISE EXCEPTION 'KORUM_LOSS_REASON: el motivo por el que KORUM asume el contracargo no encaja con el caso %.', OLD."id" USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW."outcome" = 'CLAIMED_FROM_ENTITY' AND (NEW."claimFeeCents" IS NULL OR NEW."claimFeeVatCents" IS NULL) THEN
      RAISE EXCEPTION 'Reclamar el caso % lleva la tasa de PAYCOMET del caso (aunque sea 0).', OLD."id" USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 2 · La deuda de un caso reclamado: lo que llegó a la campaña (sin IVA) más la tasa de PAYCOMET con su IVA encima (decisión 225). El resto, igual que en
--     `20261230090100_chargeback_reviews`.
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
            AND k."outcome" = 'CLAIMED_FROM_ENTITY' AND k."claimedCents" + COALESCE(k."claimFeeCents", 0) + COALESCE(k."claimFeeVatCents", 0) = NEW."originalCents"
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

-- 3 · La revisión de un caso se liga al mensaje del buzón prioritario con el que la entidad la pidió (decisión 226): de esa entidad, escrito por ella a KORUM,
--     citando la referencia del caso y dentro de los 15 días naturales desde el cierre (hasta que acaba en España el día 15). Las revisiones de antes no tienen.
--     La revisión a favor deshace además toda la tasa de PAYCOMET reclamada que quede sin rectificar, con su cuota (decisión 225): su asiento solo carga
--     pérdida de KORUM, esa tasa recuperada y su IVA, y si la tasa pasa de lo que mueve la revisión (KORUM ya dejó de reclamar parte), abona la diferencia a la
--     pérdida; lo cargado menos ese abono es lo que perdona y lo que devuelve. Si KORUM ya había dejado de reclamar toda la deuda, la revisión a favor no
--     perdona ni devuelve nada pero lleva asiento para deshacer la tasa: el CHECK de su resultado lo admite y el guardián exige entonces que deshaga algo de ella.
ALTER TABLE "ChargebackCaseReview" DROP CONSTRAINT "ChargebackCaseReview_outcome_check";
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_outcome_check" CHECK (
     ("outcome" = 'UPHELD' AND "forgivenCents" = 0 AND "returnCents" = 0 AND "journalId" IS NULL)
  OR ("outcome" = 'IN_FAVOR' AND ("forgivenCents" + "returnCents" = 0 OR "journalId" IS NOT NULL)));
ALTER TABLE "ChargebackCaseReview" ADD COLUMN "requestTicketId" INTEGER;
-- Un mismo mensaje puede pedir la revisión de varios casos: no es único.
CREATE INDEX "ChargebackCaseReview_requestTicketId_idx" ON "ChargebackCaseReview"("requestTicketId");
ALTER TABLE "ChargebackCaseReview" ADD CONSTRAINT "ChargebackCaseReview_requestTicketId_fkey" FOREIGN KEY ("requestTicketId") REFERENCES "SupportTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION "chargeback_case_review_guard"() RETURNS trigger AS $$
DECLARE
  losses BIGINT;
  owed BIGINT;
  paid_back BIGINT;
  other_debit BIGINT;
  other_credit BIGINT;
  fee_reversed BIGINT;
  vat_reversed BIGINT;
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
    IF NEW."requestTicketId" IS NULL OR NOT EXISTS (
         SELECT 1 FROM "SupportTicket" t JOIN "ChargebackCase" k ON k."id" = NEW."caseId"
          WHERE t."id" = NEW."requestTicketId" AND t."organizationId" = NEW."organizationId" AND t."fromOrganization" AND t."target" = 'SUPERADMIN'
            AND t."createdAt" >= k."resolvedAt"
            AND t."createdAt" < ((((k."resolvedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid')::date + 16)::timestamp AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC'
            AND (t."subject" || E'\n' || t."message") ~* ('(^|[^0-9A-Za-z])CB-' || NEW."caseId" || '([^0-9]|$)')
       ) THEN
      RAISE EXCEPTION 'KORUM_REVIEW_REQUEST: la revisión del caso % necesita el mensaje de la entidad que la pide, citando su referencia, en los 15 días desde el cierre.', NEW."caseId" USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."returnOffsetCents" <> 0 OR NEW."returnedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'Una revisión nace sin nada devuelto.';
    END IF;
    IF NEW."journalId" IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM "LedgerJournal" j WHERE j."id" = NEW."journalId" AND j."kind" = 'CHARGEBACK_REVIEW' AND j."organizationId" = NEW."organizationId") THEN
        RAISE EXCEPTION 'El asiento % no es el de una revisión de esta entidad.', NEW."journalId";
      END IF;
      SELECT COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" IN ('CHARGEBACK_LOSSES', 'CHARGEBACK_FEES_RECOVERED', 'TAX_PAYABLE_VAT')), 0)
               - COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'CHARGEBACK_LOSSES'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" NOT IN ('CHARGEBACK_LOSSES', 'CHARGEBACK_FEES_RECOVERED', 'TAX_PAYABLE_VAT')), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" NOT IN ('CHARGEBACK_LOSSES', 'ORG_CLAIMS_RECEIVABLE', 'ORG_REVIEW_RETURNS_PAYABLE')), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'ORG_CLAIMS_RECEIVABLE'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'CREDIT' AND e."account" = 'ORG_REVIEW_RETURNS_PAYABLE'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" = 'CHARGEBACK_FEES_RECOVERED'), 0),
             COALESCE(SUM(e."amountCents") FILTER (WHERE e."direction" = 'DEBIT' AND e."account" = 'TAX_PAYABLE_VAT'), 0)
        INTO losses, other_debit, other_credit, owed, paid_back, fee_reversed, vat_reversed FROM "EscrowLedgerEntry" e WHERE e."journalId" = NEW."journalId";
      -- Lo que deshace de la tasa nunca pasa de la tasa reclamada en el caso, ni su IVA del suyo.
      IF fee_reversed > (SELECT COALESCE(k."claimFeeCents", 0) FROM "ChargebackCase" k WHERE k."id" = NEW."caseId")
         OR vat_reversed > (SELECT COALESCE(k."claimFeeVatCents", 0) FROM "ChargebackCase" k WHERE k."id" = NEW."caseId") THEN
        RAISE EXCEPTION 'La revisión deshace más tasa de PAYCOMET de la que se reclamó en el caso % (LedgerJournal %).', NEW."caseId", NEW."journalId";
      END IF;
      IF other_debit <> 0 OR other_credit <> 0 OR losses <> NEW."forgivenCents" + NEW."returnCents" OR owed <> NEW."forgivenCents" OR paid_back <> NEW."returnCents"
         OR (NEW."forgivenCents" + NEW."returnCents" = 0 AND fee_reversed + vat_reversed = 0) THEN
        RAISE EXCEPTION 'El asiento de la revisión no coincide con lo que perdona y lo que devuelve (LedgerJournal %).', NEW."journalId";
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."caseId" IS DISTINCT FROM OLD."caseId" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."debtId" IS DISTINCT FROM OLD."debtId"
     OR NEW."outcome" IS DISTINCT FROM OLD."outcome" OR NEW."explanation" IS DISTINCT FROM OLD."explanation" OR NEW."reviewedById" IS DISTINCT FROM OLD."reviewedById"
     OR NEW."reviewedAt" IS DISTINCT FROM OLD."reviewedAt" OR NEW."forgivenCents" IS DISTINCT FROM OLD."forgivenCents" OR NEW."returnCents" IS DISTINCT FROM OLD."returnCents"
     OR NEW."journalId" IS DISTINCT FROM OLD."journalId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW."requestTicketId" IS DISTINCT FROM OLD."requestTicketId"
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

-- 4 · Adjuntos del buzón prioritario (decisión 226): hasta 3 por mensaje, PDF o imagen, de la entidad que escribe. El enlace no cambia ni se borra; al purgarse
--     la consulta, la purga borra el fichero (`FileAsset.deletedAt`) y el objeto del almacenamiento.
CREATE TABLE "SupportTicketAttachment" (
  "id" SERIAL NOT NULL,
  "ticketId" INTEGER NOT NULL,
  "fileId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupportTicketAttachment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SupportTicketAttachment_fileId_key" ON "SupportTicketAttachment"("fileId");
CREATE INDEX "SupportTicketAttachment_ticketId_idx" ON "SupportTicketAttachment"("ticketId");
ALTER TABLE "SupportTicketAttachment" ADD CONSTRAINT "SupportTicketAttachment_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupportTicketAttachment" ADD CONSTRAINT "SupportTicketAttachment_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "FileAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupportTicketAttachment" ADD CONSTRAINT "SupportTicketAttachment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION "support_ticket_attachment_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Los adjuntos del buzón no se vacían (SupportTicketAttachment).';
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Un adjunto del buzón no cambia ni se borra (SupportTicketAttachment %).', OLD."id";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "SupportTicket" t WHERE t."id" = NEW."ticketId" AND t."organizationId" = NEW."organizationId" AND t."fromOrganization" AND t."target" = 'SUPERADMIN') THEN
    RAISE EXCEPTION 'Solo un mensaje de la entidad a KORUM lleva adjuntos (SupportTicket %).', NEW."ticketId";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "FileAsset" f WHERE f."id" = NEW."fileId" AND f."organizationId" = NEW."organizationId" AND f."purpose" = 'SUPPORT_ATTACHMENT' AND f."deletedAt" IS NULL) THEN
    RAISE EXCEPTION 'El fichero % no es un adjunto de esta entidad.', NEW."fileId";
  END IF;
  -- El mensaje bloqueado: dos adjuntos a la vez no pasan del tope.
  PERFORM 1 FROM "SupportTicket" t WHERE t."id" = NEW."ticketId" FOR UPDATE;
  IF (SELECT count(*) FROM "SupportTicketAttachment" a WHERE a."ticketId" = NEW."ticketId") >= 3 THEN
    RAISE EXCEPTION 'Un mensaje lleva como mucho 3 adjuntos (SupportTicket %).', NEW."ticketId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SupportTicketAttachment_guard" BEFORE INSERT OR UPDATE OR DELETE ON "SupportTicketAttachment" FOR EACH ROW EXECUTE FUNCTION "support_ticket_attachment_guard"();
CREATE TRIGGER "SupportTicketAttachment_no_truncate" BEFORE TRUNCATE ON "SupportTicketAttachment" FOR EACH STATEMENT EXECUTE FUNCTION "support_ticket_attachment_guard"();

-- 5 · Deshacer la revisión de un aviso de PAYCOMET dado por revisado por error (decisión 228): el Super-Admin, con su segundo factor y una nota, lo devuelve a
--     `FAILED` para volver a asentarlo. Solo ese paso; se guarda quién, cuándo y su nota (lo último; la auditoría guarda cada vez). El aviso en sí no cambia.
ALTER TABLE "WebhookEvent" ADD COLUMN "reviewUndoneAt" TIMESTAMP(3), ADD COLUMN "reviewUndoneById" TEXT, ADD COLUMN "reviewUndoNote" TEXT;
ALTER TABLE "WebhookEvent" ADD CONSTRAINT "WebhookEvent_review_undo_check" CHECK (
     ("reviewUndoneAt" IS NULL AND "reviewUndoneById" IS NULL AND "reviewUndoNote" IS NULL)
  OR ("reviewUndoneAt" IS NOT NULL AND "reviewUndoneById" IS NOT NULL AND "reviewUndoNote" IS NOT NULL AND char_length("reviewUndoNote") BETWEEN 1 AND 2000)
);
-- Un aviso de devolución marcado como repetido (N67) no asentó nada: la marca va en el propio aviso (su alerta se borra a los 12 meses de cerrarse), para que
-- nunca cuente como devolución ya hecha al volver a asentar otro del mismo pedido.
ALTER TABLE "WebhookEvent" ADD COLUMN "repeatedRefundAt" TIMESTAMP(3);
-- Los que el Sprint 5.20c3c ya marcó (solo con su alerta y su auditoría) reciben la marca: desde la auditoría, que no se purga como la alerta, y desde la
-- alerta si aún existe.
UPDATE "WebhookEvent" w SET "repeatedRefundAt" = a."at"
  FROM (SELECT "targetId", MIN("occurredAt") AS "at" FROM "AuditLog" WHERE "action" = 'payment.refund_notice_repeated' AND "targetType" = 'WebhookEvent' GROUP BY "targetId") a
 WHERE w."id"::text = a."targetId" AND w."repeatedRefundAt" IS NULL AND w."status" = 'PROCESSED';
UPDATE "WebhookEvent" w SET "repeatedRefundAt" = o."firstSeenAt"
  FROM "OpsAlert" o
 WHERE o."dedupeKey" = 'REFUND_NOTICE_REPEATED:' || w."id"::text AND w."repeatedRefundAt" IS NULL AND w."status" = 'PROCESSED';

CREATE OR REPLACE FUNCTION "webhook_event_reviewed_final"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'REVIEWED' AND ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
    -- Deshacer: vuelve a `FAILED` sin la revisión, con quién, cuándo y por qué se deshizo; nada más del aviso cambia.
    IF NOT (NEW."status" = 'FAILED' AND NEW."reviewedAt" IS NULL AND NEW."reviewUndoneAt" IS NOT NULL AND NEW."reviewUndoneAt" IS DISTINCT FROM OLD."reviewUndoneAt"
            AND NEW."provider" = OLD."provider" AND NEW."externalEventId" = OLD."externalEventId" AND NEW."signatureValid" = OLD."signatureValid"
            AND NEW."payloadJson" = OLD."payloadJson" AND NEW."receivedAt" = OLD."receivedAt" AND NEW."processedAt" IS NOT DISTINCT FROM OLD."processedAt"
            AND NEW."attempts" = OLD."attempts" AND NEW."paycometOrder" IS NOT DISTINCT FROM OLD."paycometOrder"
            AND NEW."repeatedRefundAt" IS NOT DISTINCT FROM OLD."repeatedRefundAt") THEN
      RAISE EXCEPTION 'Un aviso revisado a mano solo cambia para deshacer su revisión (WebhookEvent %).', OLD."id";
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" = 'REVIEWED' AND OLD."status" NOT IN ('RECEIVED', 'FAILED', 'REVIEWED') THEN
    RAISE EXCEPTION 'Solo se revisa a mano un aviso sin asentar (WebhookEvent %).', OLD."id";
  END IF;
  IF NEW."reviewUndoneAt" IS DISTINCT FROM OLD."reviewUndoneAt" OR NEW."reviewUndoneById" IS DISTINCT FROM OLD."reviewUndoneById" OR NEW."reviewUndoNote" IS DISTINCT FROM OLD."reviewUndoNote" THEN
    RAISE EXCEPTION 'Lo deshecho de un aviso solo se escribe al deshacer su revisión (WebhookEvent %).', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- `search_path` fijo, con pg_temp al final, en las funciones nuevas y en las redefinidas (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde, y leen
-- otras tablas: no deben depender del de la conexión ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['chargeback_case_keep_history()', 'entity_debt_guard()', 'chargeback_case_review_guard()', 'support_ticket_attachment_guard()', 'webhook_event_reviewed_final()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
