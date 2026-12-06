-- Sprint 5.20c3 · Deuda por incumplimiento que pone el Super-Admin (N33, decisiones 196 y 213) y campañas al 0 % que nunca pagan deudas (N61, decisión 211).
--
-- 1 · La deuda por incumplimiento: su tipo (comisión que correspondía o penalización), su motivo de la lista cerrada, la explicación que recibe la entidad, el
--     asiento con el que nace y, en una campaña al 0 %, el tope con el que se comprobó (decisión 213). La base comprueba al crearla que el asiento es el suyo y
--     que lo que la entidad debe en él es el importe de la deuda; después no cambia, como las demás.
-- 2 · La factura completa de la comisión que correspondía identifica su deuda, y una factura emitida tampoco cambia de deuda.
-- 3 · Una campaña al 0 % (la que declaró su destino) nunca paga deudas de la entidad: su liquidación no descuenta nada.

-- 1 -------------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EntityDebt" ADD COLUMN "breachKind" "EntityBreachKind";
ALTER TABLE "EntityDebt" ADD COLUMN "breachReason" "EntityBreachReason";
ALTER TABLE "EntityDebt" ADD COLUMN "breachExplanation" TEXT;
ALTER TABLE "EntityDebt" ADD COLUMN "breachJournalId" INTEGER;
ALTER TABLE "EntityDebt" ADD COLUMN "breachCapCents" INTEGER;
CREATE UNIQUE INDEX "EntityDebt_breachJournalId_key" ON "EntityDebt"("breachJournalId");
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_breachJournalId_fkey" FOREIGN KEY ("breachJournalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EntityDebt" DROP CONSTRAINT "EntityDebt_origin_check";
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_origin_check" CHECK (
     ("origin" = 'REFUND_CHARGE' AND "entityRefundChargeId" IS NOT NULL AND "chargebackCaseId" IS NULL AND "breachJournalId" IS NULL)
  OR ("origin" = 'CHARGEBACK_CLAIM' AND "chargebackCaseId" IS NOT NULL AND "entityRefundChargeId" IS NULL AND "breachJournalId" IS NULL)
  OR ("origin" = 'BREACH' AND "breachJournalId" IS NOT NULL AND "entityRefundChargeId" IS NULL AND "chargebackCaseId" IS NULL)
);
-- Los datos del incumplimiento van todos o ninguno, solo en una deuda por incumplimiento; el tope, solo y siempre en la de una campaña al 0 %. Cada motivo,
-- su tipo (decisión 214): el dinero de una campaña al 0 % en otro destino es la comisión que correspondía y otro incumplimiento, una penalización. Sin motivo
-- (una deuda que no es por incumplimiento), la comparación con NULL dejaría pasar cualquier cosa: COALESCE la convierte en «no es una campaña al 0 %».
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_breach_check" CHECK (
      (("origin" = 'BREACH') = ("breachKind" IS NOT NULL))
  AND (("breachKind" IS NULL) = ("breachReason" IS NULL))
  AND (("breachKind" IS NULL) = ("breachExplanation" IS NULL))
  AND (COALESCE("breachReason" = 'EXEMPT_PURPOSE_MISUSE', false) = ("breachCapCents" IS NOT NULL))
  AND (COALESCE("breachReason" = 'EXEMPT_PURPOSE_MISUSE', false) = COALESCE("breachKind" = 'COMMISSION', false))
  AND ("breachCapCents" IS NULL OR "originalCents" <= "breachCapCents")
  AND ("breachExplanation" IS NULL OR char_length("breachExplanation") BETWEEN 20 AND 2000)
);

-- La guarda de la deuda (la última, del Sprint 5.20c2), con la deuda por incumplimiento: nace con su asiento, de su entidad y de su iniciativa, en el que la
-- entidad debe exactamente su importe; la de una campaña al 0 % solo en una campaña que declaró su destino. Sus datos no cambian después.
CREATE OR REPLACE FUNCTION "entity_debt_guard"() RETURNS trigger AS $$
DECLARE
  moved INTEGER;
  owed INTEGER;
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

-- 2 -------------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "Invoice" ADD COLUMN "entityDebtId" INTEGER;
CREATE INDEX "Invoice_entityDebtId_idx" ON "Invoice"("entityDebtId");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_entityDebtId_fkey" FOREIGN KEY ("entityDebtId") REFERENCES "EntityDebt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- La misma guarda de la migración `20261224090000_entity_refund_charges`, con la deuda entre lo que una factura emitida ya no cambia.
CREATE OR REPLACE FUNCTION "Invoice_immutable_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: una factura emitida no se borra (%)', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."invoiceNumber" IS DISTINCT FROM OLD."invoiceNumber" OR NEW."idempotencyKey" IS DISTINCT FROM OLD."idempotencyKey"
     OR NEW."issuerTaxId" IS DISTINCT FROM OLD."issuerTaxId" OR NEW."issuerName" IS DISTINCT FROM OLD."issuerName" OR NEW."issuerAddress" IS DISTINCT FROM OLD."issuerAddress"
     OR NEW."series" IS DISTINCT FROM OLD."series" OR NEW."invoiceType" IS DISTINCT FROM OLD."invoiceType"
     OR NEW."rectifiesInvoiceId" IS DISTINCT FROM OLD."rectifiesInvoiceId" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."sponsorId" IS DISTINCT FROM OLD."sponsorId" OR NEW."payoutId" IS DISTINCT FROM OLD."payoutId"
     OR NEW."contributionId" IS DISTINCT FROM OLD."contributionId" OR NEW."entityRefundChargeId" IS DISTINCT FROM OLD."entityRefundChargeId"
     OR NEW."entityDebtId" IS DISTINCT FROM OLD."entityDebtId"
     OR NEW."concept" IS DISTINCT FROM OLD."concept"
     OR NEW."baseAmountCents" IS DISTINCT FROM OLD."baseAmountCents" OR NEW."taxRateBps" IS DISTINCT FROM OLD."taxRateBps"
     OR NEW."taxAmountCents" IS DISTINCT FROM OLD."taxAmountCents" OR NEW."totalAmountCents" IS DISTINCT FROM OLD."totalAmountCents"
     OR NEW."prevVerifactuHash" IS DISTINCT FROM OLD."prevVerifactuHash" OR NEW."verifactuHash" IS DISTINCT FROM OLD."verifactuHash"
     OR NEW."verifactuQrUrl" IS DISTINCT FROM OLD."verifactuQrUrl" OR NEW."issuedAt" IS DISTINCT FROM OLD."issuedAt"
     OR (OLD."purgedAt" IS NOT NULL AND NEW."purgedAt" IS DISTINCT FROM OLD."purgedAt") THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: la factura % ya está emitida', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  -- El destinatario solo cambia para borrarse (al cumplir el plazo) o para volver a cifrar su NIF con otra clave (rotación, mismo contenido).
  IF NEW."purgedAt" IS NULL AND (NEW."recipientName" IS DISTINCT FROM OLD."recipientName" OR NEW."recipientAddress" IS DISTINCT FROM OLD."recipientAddress"
     OR (NEW."recipientTaxIdEnc" IS NULL) <> (OLD."recipientTaxIdEnc" IS NULL)) THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: el destinatario de la factura % no cambia', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."purgedAt" IS NOT NULL AND (NEW."recipientName" IS NOT NULL OR NEW."recipientTaxIdEnc" IS NOT NULL OR NEW."recipientAddress" IS NOT NULL) THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: la factura % borrada conserva datos del destinatario', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- 3 -------------------------------------------------------------------------------------------------------------------------------------------------------
-- Una liquidación de una campaña al 0 % no descuenta deuda (al pedirla, al firmarla, en la entrega automática ni con «Descontad toda la deuda»). Se comprueba al
-- escribir lo descontado, no con un CHECK: una liquidación anterior que ya lo descontó sigue como estaba y puede seguir su camino (enviarse, ejecutarse).
CREATE OR REPLACE FUNCTION "escrow_payout_exempt_no_debt"() RETURNS trigger AS $$
BEGIN
  IF NEW."debtCollectedCents" <= 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."debtCollectedCents" = OLD."debtCollectedCents" THEN
      RETURN NEW;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM "Initiative" i WHERE i."id" = NEW."initiativeId" AND i."exemptPurposeType" IS NOT NULL) THEN
    RAISE EXCEPTION 'KORUM_EXEMPT_NO_DEBT: la liquidación de una campaña al 0 %% no paga deudas de la entidad (iniciativa %)', NEW."initiativeId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EscrowPayout_exempt_no_debt"
  BEFORE INSERT OR UPDATE OF "debtCollectedCents" ON "EscrowPayout"
  FOR EACH ROW EXECUTE FUNCTION "escrow_payout_exempt_no_debt"();

CREATE OR REPLACE FUNCTION "entity_debt_movement_exempt_no_debt"() RETURNS trigger AS $$
BEGIN
  IF NEW."payoutId" IS NOT NULL AND EXISTS (
       SELECT 1 FROM "EscrowPayout" p JOIN "Initiative" i ON i."id" = p."initiativeId" WHERE p."id" = NEW."payoutId" AND i."exemptPurposeType" IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'KORUM_EXEMPT_NO_DEBT: la liquidación % es de una campaña al 0 %% y no paga deudas de la entidad', NEW."payoutId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtMovement_exempt_no_debt"
  BEFORE INSERT ON "EntityDebtMovement"
  FOR EACH ROW EXECUTE FUNCTION "entity_debt_movement_exempt_no_debt"();

-- `search_path` fijo, con pg_temp al final, en las funciones redefinidas y en las nuevas (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde, y estas
-- leen otras tablas: no deben depender del de la conexión ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['entity_debt_guard()', '"Invoice_immutable_guard"()', 'escrow_payout_exempt_no_debt()', 'entity_debt_movement_exempt_no_debt()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
