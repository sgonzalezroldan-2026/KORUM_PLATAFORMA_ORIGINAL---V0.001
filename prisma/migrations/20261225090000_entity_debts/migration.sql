-- Sprint 5.20c · Deudas de la entidad: aviso, plazo, cobro de sus liquidaciones y ajuste desde la consola (N25, N54; decisiones 190 a 194).
--
-- Una entidad puede deber dinero a KORUM por dos caminos: el cargo por las devoluciones que provocó y que su venta no cubrió (Sprint 5.20b2) y lo que se le
-- reclama al cerrar un contracargo (Sprint 5.19b). Hasta ahora quedaba en el libro mayor y nada más. Desde este sprint:
--
-- 1. Cada deuda tiene su fila (`EntityDebt`): de dónde sale, cuánto, cuándo se avisó (`noticeAt`) y hasta cuándo se paga (`dueAt`, 30 días por defecto, que el
--    Super-Admin puede ampliar pero nunca acortar; `originalDueAt` guarda el plazo con el que nació, para mover el cobro entero los mismos días). Lo pendiente (`outstandingCents`) lo lleva la base: es el importe menos sus movimientos, y no se escribe a mano.
-- 2. Cada cosa que baja una deuda es un movimiento inmutable (`EntityDebtMovement`) con su asiento: lo descontado de una liquidación, lo perdonado por el
--    Super-Admin (con su rectificativa si la deuda llevaba factura) y lo que se da por perdido porque no se paga (pérdida de KORUM, la factura no se toca). La base
--    no deja bajar una deuda por debajo de cero ni cobrar dos veces de la misma liquidación.
-- 3. La liquidación guarda lo que descuenta de la deuda (`debtCollectedCents`), que entra en lo firmado. Si la deuda se lleva todo lo que queda, la plataforma la
--    cierra sola, sin firmas (`closedByDebtAt`, como la venta que el cargo se lleva entera de la decisión 184).
-- 4. Los umbrales del cobro (plazo, día del cobro entero, importe pequeño y porcentajes) viven en el motor de reglas.
-- 5. Las deudas que ya existían se dan de alta con el aviso en el día de esta migración: su plazo empieza ahora, porque nadie se lo había dicho.

-- 1 · Tipos ------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TYPE "LedgerAccount" ADD VALUE 'ORG_DEBT_WRITE_OFFS';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_DEBT_ADJUSTMENT';
ALTER TYPE "OpsAlertType" ADD VALUE 'ENTITY_DEBT_FULL_COLLECTION';

CREATE TYPE "EntityDebtOrigin" AS ENUM ('REFUND_CHARGE', 'CHARGEBACK_CLAIM');
CREATE TYPE "EntityDebtMovementKind" AS ENUM ('PAYOUT_COLLECTION', 'FORGIVEN', 'WRITTEN_OFF');
CREATE TYPE "EntityDebtAdjustReason" AS ENUM ('AGREEMENT', 'CALCULATION_ERROR', 'CASE_REVIEW', 'UNPAID_WRITE_OFF', 'OTHER');

-- 4 · Umbrales en el motor de reglas (decisión 191) ---------------------------------------------------------------------------------------------------------
ALTER TABLE "GlobalConfig"
  ADD COLUMN "debtTermDays" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN "debtFullCollectionDays" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "debtSmallCents" INTEGER NOT NULL DEFAULT 10000,
  ADD COLUMN "debtInTermBps" INTEGER NOT NULL DEFAULT 2500,
  ADD COLUMN "debtOverdueBps" INTEGER NOT NULL DEFAULT 5000;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_debt_rules_check" CHECK (
      "debtTermDays" BETWEEN 1 AND 365
  AND "debtFullCollectionDays" > "debtTermDays" AND "debtFullCollectionDays" <= 730
  AND "debtSmallCents" BETWEEN 0 AND 100000000
  AND "debtInTermBps" BETWEEN 0 AND 10000 AND "debtOverdueBps" BETWEEN "debtInTermBps" AND 10000
);

-- 1 · La deuda ---------------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "EntityDebt" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "origin" "EntityDebtOrigin" NOT NULL,
    "entityRefundChargeId" INTEGER,
    "chargebackCaseId" INTEGER,
    "initiativeId" INTEGER NOT NULL,
    "originalCents" INTEGER NOT NULL,
    "outstandingCents" INTEGER NOT NULL,
    "noticeAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "originalDueAt" TIMESTAMP(3) NOT NULL,
    "publishBlockLiftedAt" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EntityDebt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EntityDebt_amounts_check" CHECK ("originalCents" > 0 AND "outstandingCents" >= 0 AND "outstandingCents" <= "originalCents" AND "originalDueAt" > "noticeAt" AND "dueAt" >= "originalDueAt"),
    CONSTRAINT "EntityDebt_origin_check" CHECK (
         ("origin" = 'REFUND_CHARGE' AND "entityRefundChargeId" IS NOT NULL AND "chargebackCaseId" IS NULL)
      OR ("origin" = 'CHARGEBACK_CLAIM' AND "chargebackCaseId" IS NOT NULL AND "entityRefundChargeId" IS NULL)
    ),
    CONSTRAINT "EntityDebt_settled_check" CHECK (("outstandingCents" = 0) = ("settledAt" IS NOT NULL))
);
CREATE UNIQUE INDEX "EntityDebt_entityRefundChargeId_key" ON "EntityDebt"("entityRefundChargeId");
CREATE UNIQUE INDEX "EntityDebt_chargebackCaseId_key" ON "EntityDebt"("chargebackCaseId");
CREATE INDEX "EntityDebt_organizationId_settledAt_idx" ON "EntityDebt"("organizationId", "settledAt");
CREATE INDEX "EntityDebt_settledAt_dueAt_idx" ON "EntityDebt"("settledAt", "dueAt");
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_entityRefundChargeId_fkey" FOREIGN KEY ("entityRefundChargeId") REFERENCES "EntityRefundCharge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_chargebackCaseId_fkey" FOREIGN KEY ("chargebackCaseId") REFERENCES "ChargebackCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2 · Lo que baja una deuda --------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "EntityDebtMovement" (
    "id" SERIAL NOT NULL,
    "debtId" INTEGER NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "EntityDebtMovementKind" NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "journalId" INTEGER NOT NULL,
    "payoutId" INTEGER,
    "reason" "EntityDebtAdjustReason",
    "explanation" TEXT,
    "actorUserId" TEXT,
    "invoiceId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EntityDebtMovement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EntityDebtMovement_amount_check" CHECK ("amountCents" > 0),
    -- Lo descontado de una liquidación lo hace la plataforma; perdonar o dar por perdida una deuda, el Super-Admin, con su motivo y su explicación.
    CONSTRAINT "EntityDebtMovement_kind_check" CHECK (
         ("kind" = 'PAYOUT_COLLECTION' AND "payoutId" IS NOT NULL AND "reason" IS NULL AND "explanation" IS NULL AND "actorUserId" IS NULL AND "invoiceId" IS NULL)
      OR ("kind" = 'FORGIVEN' AND "payoutId" IS NULL AND "reason" IS NOT NULL AND "reason" <> 'UNPAID_WRITE_OFF' AND "explanation" IS NOT NULL AND "actorUserId" IS NOT NULL)
      OR ("kind" = 'WRITTEN_OFF' AND "payoutId" IS NULL AND "reason" = 'UNPAID_WRITE_OFF' AND "explanation" IS NOT NULL AND "actorUserId" IS NOT NULL AND "invoiceId" IS NULL)
    ),
    CONSTRAINT "EntityDebtMovement_explanation_check" CHECK ("explanation" IS NULL OR char_length("explanation") BETWEEN 20 AND 2000)
);
CREATE UNIQUE INDEX "EntityDebtMovement_debtId_payoutId_key" ON "EntityDebtMovement"("debtId", "payoutId");
CREATE INDEX "EntityDebtMovement_organizationId_idx" ON "EntityDebtMovement"("organizationId");
CREATE INDEX "EntityDebtMovement_payoutId_idx" ON "EntityDebtMovement"("payoutId");
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "EntityDebt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "EscrowPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3 · Lo que descuenta la liquidación ----------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EscrowPayout" ADD COLUMN "debtCollectedCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EscrowPayout" ADD COLUMN "closedByDebtAt" TIMESTAMP(3);
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_debt_collected_check" CHECK ("debtCollectedCents" >= 0);
-- Neto 0 solo en una venta cerrada por el cargo o en una liquidación que la deuda se lleva entera.
ALTER TABLE "EscrowPayout" DROP CONSTRAINT "EscrowPayout_amounts_valid";
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_amounts_valid" CHECK (
  "korumFeeSettledCents" >= 0 AND ("netPaidCents" > 0 OR ("netPaidCents" = 0 AND ("closedByChargeAt" IS NOT NULL OR "closedByDebtAt" IS NOT NULL)))
);
-- La que la deuda se lleva entera no entrega nada: neto 0, con lo descontado, sin quién la pidió, ni confirmación, ni marca de entrega automática ni de cargo.
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_closed_by_debt_check" CHECK (
  "closedByDebtAt" IS NULL OR (
        "netPaidCents" = 0 AND "debtCollectedCents" > 0 AND "autoDeliveredAt" IS NULL AND "closedByChargeAt" IS NULL
    AND "requestedById" IS NULL AND "purposeConfirmedAt" IS NULL AND "destinationType" = 'ORGANIZATION'
  )
);

-- La guarda de las liquidaciones (`20261224090000_entity_refund_charges`), con lo descontado de la deuda y la marca nueva: los dos entran en lo que no cambia
-- después de aprobarse, y la liquidación que la deuda se lleva entera se aprueba sin la confirmación del destino (no sale nada hacia la entidad).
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
     OR OLD."status" = 'EXECUTED'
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
  ) THEN
    RAISE EXCEPTION 'La liquidación % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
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

-- 1 y 2 · Guardas de la deuda y de sus movimientos ---------------------------------------------------------------------------------------------------------
-- Al nacer: lo pendiente es el importe entero y coincide con su origen (la deuda del cargo o lo reclamado en el caso), de la misma entidad.
CREATE OR REPLACE FUNCTION "entity_debt_guard"() RETURNS trigger AS $$
DECLARE
  moved INTEGER;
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
    NEW."outstandingCents" := NEW."originalCents";
    NEW."originalDueAt" := NEW."dueAt";
    NEW."settledAt" := NULL;
    RETURN NEW;
  END IF;
  -- Al cambiar: lo que la define no cambia; el plazo solo se alarga; lo pendiente es siempre el importe menos sus movimientos.
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."origin" IS DISTINCT FROM OLD."origin"
     OR NEW."entityRefundChargeId" IS DISTINCT FROM OLD."entityRefundChargeId" OR NEW."chargebackCaseId" IS DISTINCT FROM OLD."chargebackCaseId"
     OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."originalCents" IS DISTINCT FROM OLD."originalCents"
     OR NEW."noticeAt" IS DISTINCT FROM OLD."noticeAt" OR NEW."originalDueAt" IS DISTINCT FROM OLD."originalDueAt" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'La deuda % no se edita: se baja con un movimiento.', OLD."id";
  END IF;
  IF NEW."dueAt" < OLD."dueAt" THEN
    RAISE EXCEPTION 'El plazo de la deuda % solo se puede ampliar.', OLD."id";
  END IF;
  SELECT COALESCE(SUM(m."amountCents"), 0) INTO moved FROM "EntityDebtMovement" m WHERE m."debtId" = OLD."id";
  NEW."outstandingCents" := OLD."originalCents" - moved;
  IF NEW."outstandingCents" = 0 THEN
    NEW."settledAt" := COALESCE(OLD."settledAt", statement_timestamp() AT TIME ZONE 'UTC');
  ELSE
    NEW."settledAt" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebt_guard" BEFORE INSERT OR UPDATE OR DELETE ON "EntityDebt" FOR EACH ROW EXECUTE FUNCTION "entity_debt_guard"();

-- Un movimiento no se cambia ni se borra; al escribirlo, la deuda se bloquea y no puede bajar de cero; lo descontado de una liquidación no pasa de lo que esa
-- liquidación dice que descuenta, y es de la misma entidad.
CREATE OR REPLACE FUNCTION "entity_debt_movement_guard"() RETURNS trigger AS $$
DECLARE
  debt "EntityDebt";
  moved INTEGER;
  collected INTEGER;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Un movimiento de una deuda no se cambia ni se borra (EntityDebtMovement %).', OLD."id";
  END IF;
  SELECT * INTO debt FROM "EntityDebt" WHERE "id" = NEW."debtId" FOR UPDATE;
  IF debt."organizationId" IS DISTINCT FROM NEW."organizationId" THEN
    RAISE EXCEPTION 'El movimiento no es de la entidad de su deuda (EntityDebt %).', NEW."debtId";
  END IF;
  SELECT COALESCE(SUM(m."amountCents"), 0) INTO moved FROM "EntityDebtMovement" m WHERE m."debtId" = NEW."debtId";
  IF moved + NEW."amountCents" > debt."originalCents" THEN
    RAISE EXCEPTION 'La deuda % quedaría por debajo de cero.', NEW."debtId";
  END IF;
  IF NEW."payoutId" IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM "EscrowPayout" p WHERE p."id" = NEW."payoutId" AND p."organizationId" = NEW."organizationId" AND p."status" IN ('APPROVED', 'PROCESSING', 'EXECUTED')) THEN
      RAISE EXCEPTION 'Lo descontado no es de una liquidación aprobada de la entidad (EscrowPayout %).', NEW."payoutId";
    END IF;
    SELECT COALESCE(SUM(m."amountCents"), 0) INTO collected FROM "EntityDebtMovement" m WHERE m."payoutId" = NEW."payoutId";
    IF collected + NEW."amountCents" > (SELECT p."debtCollectedCents" FROM "EscrowPayout" p WHERE p."id" = NEW."payoutId") THEN
      RAISE EXCEPTION 'La liquidación % descontaría más deuda de la que dice.', NEW."payoutId";
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtMovement_guard" BEFORE INSERT OR UPDATE OR DELETE ON "EntityDebtMovement" FOR EACH ROW EXECUTE FUNCTION "entity_debt_movement_guard"();

-- Tras cada movimiento, lo pendiente de su deuda se recalcula (la guarda de la deuda lo hace al tocar la fila).
CREATE OR REPLACE FUNCTION "entity_debt_movement_apply"() RETURNS trigger AS $$
BEGIN
  UPDATE "EntityDebt" SET "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC' WHERE "id" = NEW."debtId";
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtMovement_apply" AFTER INSERT ON "EntityDebtMovement" FOR EACH ROW EXECUTE FUNCTION "entity_debt_movement_apply"();

-- 5 · Las deudas que ya existían: su aviso y su plazo empiezan hoy -----------------------------------------------------------------------------------------
-- El plazo, como el de una deuda nueva (`debtDueAt`): hasta las 23:59 de España del día 30 desde hoy. `originalDueAt` lo pone la guarda al insertar.
INSERT INTO "EntityDebt" ("organizationId", "origin", "entityRefundChargeId", "initiativeId", "originalCents", "outstandingCents", "noticeAt", "dueAt", "originalDueAt", "createdAt", "updatedAt")
SELECT c."organizationId", 'REFUND_CHARGE', c."id", c."initiativeId", c."debtCents", c."debtCents",
       statement_timestamp() AT TIME ZONE 'UTC',
       ((date_trunc('day', statement_timestamp() AT TIME ZONE 'Europe/Madrid') + INTERVAL '30 days 23 hours 59 minutes') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC',
       ((date_trunc('day', statement_timestamp() AT TIME ZONE 'Europe/Madrid') + INTERVAL '30 days 23 hours 59 minutes') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC',
       statement_timestamp() AT TIME ZONE 'UTC', statement_timestamp() AT TIME ZONE 'UTC'
  FROM "EntityRefundCharge" c
 WHERE c."debtCents" > 0;

INSERT INTO "EntityDebt" ("organizationId", "origin", "chargebackCaseId", "initiativeId", "originalCents", "outstandingCents", "noticeAt", "dueAt", "originalDueAt", "createdAt", "updatedAt")
SELECT k."organizationId", 'CHARGEBACK_CLAIM', k."id", k."initiativeId", k."claimedCents", k."claimedCents",
       statement_timestamp() AT TIME ZONE 'UTC',
       ((date_trunc('day', statement_timestamp() AT TIME ZONE 'Europe/Madrid') + INTERVAL '30 days 23 hours 59 minutes') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC',
       ((date_trunc('day', statement_timestamp() AT TIME ZONE 'Europe/Madrid') + INTERVAL '30 days 23 hours 59 minutes') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC',
       statement_timestamp() AT TIME ZONE 'UTC', statement_timestamp() AT TIME ZONE 'UTC'
  FROM "ChargebackCase" k
 WHERE k."outcome" = 'CLAIMED_FROM_ENTITY' AND k."claimedCents" > 0;

-- `search_path` fijo, con pg_temp al final, en la función redefinida y en las nuevas (como desde el Sprint 5.10b): leen otras tablas y no deben depender del de
-- la conexión ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['escrow_payout_keep_history()', 'entity_debt_guard()', 'entity_debt_movement_guard()', 'entity_debt_movement_apply()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
