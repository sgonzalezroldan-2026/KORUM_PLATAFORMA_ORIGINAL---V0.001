-- Sprint 5.20c2 · La entidad paga lo que debe desde su panel y lo que queda de las deudas (N55, N62; decisiones 188, 195, 199, 201, 202 y 203).
--
-- 1. **Pago desde el panel** (`EntityDebtPayment`, pedido `KE`): una persona firmante paga con tarjeta o Bizum toda la deuda o una parte, de una deuda o de todas
--    (de la más antigua a la más nueva). El pago confirmado baja la deuda con un movimiento `PANEL_PAYMENT` y su asiento; lo que sobre (otro pago, una
--    liquidación o una rebaja se cruzaron) se devuelve entero al mismo medio de pago. Nunca se cobra más de lo que se debe.
-- 2. **Contracargo de un pago de deuda** (decisión 203): el pago se deshace y la deuda vuelve a como estaba, con su plazo (`PANEL_PAYMENT_REVERSED`). No es subir la
--    deuda: el pago no llegó a ser. Por eso los movimientos llevan signo y las guardas lo suman así.
-- 3. **El día del cobro entero se fija al nacer** (decisión 199, N62): `originalFullCollectionAt`, como `originalDueAt`. Cambiar «Días hasta el cobro entero» en el
--    motor de reglas vale solo para las deudas nuevas; ampliar el plazo lo sigue moviendo los mismos días (lo calcula la aplicación desde estas dos fechas).
-- 4. **«Descontad toda la deuda»** (decisión 202): la marca de la entidad (`Organization.debtFullDeductionAt`) que hace que cada liquidación descuente todo lo que
--    quepa, sin los porcentajes de la etapa, hasta saldarla.
-- 5. **La suspensión por una deuda vencida se levanta sola** al pagarla entera (decisión 206).

-- 1 · El pago -------------------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "EntityDebtPayment" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "debtId" INTEGER,
    "paycometOrder" TEXT NOT NULL,
    "paymentMethod" "PaymentMethod" NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "status" "EntityDebtPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "payerUserId" TEXT,
    "locale" "Locale" NOT NULL DEFAULT 'es',
    "paycometAuthCode" TEXT,
    "appliedCents" INTEGER NOT NULL DEFAULT 0,
    "excessCents" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "chargebackAt" TIMESTAMP(3),
    "refundSendingAt" TIMESTAMP(3),
    "excessRefundedAt" TIMESTAMP(3),
    "excessCancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EntityDebtPayment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EntityDebtPayment_amounts_check" CHECK ("amountCents" > 0 AND "appliedCents" >= 0 AND "excessCents" >= 0),
    CONSTRAINT "EntityDebtPayment_method_check" CHECK ("paymentMethod" IN ('CARD', 'BIZUM')),
    CONSTRAINT "EntityDebtPayment_order_check" CHECK ("paycometOrder" ~ '^KE[0-9A-F]{16}$'),
    -- Sin cobrar no se aplica ni sobra nada; cobrado, lo aplicado más lo que sobra es lo cobrado, con su código de autorización.
    CONSTRAINT "EntityDebtPayment_status_check" CHECK (
         ("status" IN ('PENDING', 'FAILED') AND "appliedCents" = 0 AND "excessCents" = 0 AND "completedAt" IS NULL AND "chargebackAt" IS NULL)
      OR ("status" = 'COMPLETED' AND "appliedCents" + "excessCents" = "amountCents" AND "completedAt" IS NOT NULL AND "paycometAuthCode" IS NOT NULL AND "chargebackAt" IS NULL)
      OR ("status" = 'CHARGEBACK' AND "appliedCents" + "excessCents" = "amountCents" AND "completedAt" IS NOT NULL AND "paycometAuthCode" IS NOT NULL AND "chargebackAt" IS NOT NULL)
    ),
    -- Lo que sobra se devuelve o, si antes llega un contracargo, ya no se devuelve: nunca las dos cosas.
    CONSTRAINT "EntityDebtPayment_excess_check" CHECK (
      ("excessRefundedAt" IS NULL OR "excessCents" > 0) AND ("excessCancelledAt" IS NULL OR "excessCents" > 0)
      AND NOT ("excessRefundedAt" IS NOT NULL AND "excessCancelledAt" IS NOT NULL)
      AND ("excessCancelledAt" IS NULL OR "status" = 'CHARGEBACK')
    )
);

CREATE UNIQUE INDEX "EntityDebtPayment_paycometOrder_key" ON "EntityDebtPayment"("paycometOrder");
CREATE INDEX "EntityDebtPayment_organizationId_status_idx" ON "EntityDebtPayment"("organizationId", "status");
CREATE INDEX "EntityDebtPayment_status_excess_idx" ON "EntityDebtPayment"("status", "excessRefundedAt");

ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "EntityDebt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_payerUserId_fkey" FOREIGN KEY ("payerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Lo que define el pago no cambia; el estado solo avanza (pendiente o fallido → cobrado → contracargo) y lo aplicado y lo que sobra se fijan al cobrarse.
CREATE OR REPLACE FUNCTION "entity_debt_payment_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un pago de deuda no se borra (EntityDebtPayment %).', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'Un pago de deuda nace pendiente.';
    END IF;
    IF NEW."debtId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "EntityDebt" d WHERE d."id" = NEW."debtId" AND d."organizationId" = NEW."organizationId") THEN
      RAISE EXCEPTION 'El pago no es de una deuda de su entidad (EntityDebt %).', NEW."debtId";
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."debtId" IS DISTINCT FROM OLD."debtId" OR NEW."paycometOrder" IS DISTINCT FROM OLD."paycometOrder"
     OR NEW."paymentMethod" IS DISTINCT FROM OLD."paymentMethod" OR NEW."amountCents" IS DISTINCT FROM OLD."amountCents" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."locale" IS DISTINCT FROM OLD."locale" OR (NEW."payerUserId" IS DISTINCT FROM OLD."payerUserId" AND NEW."payerUserId" IS NOT NULL) THEN
    RAISE EXCEPTION 'El pago de deuda % no se edita.', OLD."id";
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PENDING' AND NEW."status" IN ('COMPLETED', 'FAILED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" = 'COMPLETED')
    OR (OLD."status" = 'COMPLETED' AND NEW."status" = 'CHARGEBACK')
  ) THEN
    RAISE EXCEPTION 'El pago de deuda % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  IF OLD."status" IN ('COMPLETED', 'CHARGEBACK') AND (
       NEW."appliedCents" IS DISTINCT FROM OLD."appliedCents" OR NEW."excessCents" IS DISTINCT FROM OLD."excessCents"
    OR NEW."completedAt" IS DISTINCT FROM OLD."completedAt" OR NEW."paycometAuthCode" IS DISTINCT FROM OLD."paycometAuthCode"
    OR (OLD."excessRefundedAt" IS NOT NULL AND NEW."excessRefundedAt" IS DISTINCT FROM OLD."excessRefundedAt")
    OR (OLD."excessCancelledAt" IS NOT NULL AND NEW."excessCancelledAt" IS DISTINCT FROM OLD."excessCancelledAt")
    OR (OLD."chargebackAt" IS NOT NULL AND NEW."chargebackAt" IS DISTINCT FROM OLD."chargebackAt")
  ) THEN
    RAISE EXCEPTION 'Lo cobrado del pago de deuda % ya no se cambia.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtPayment_guard" BEFORE INSERT OR UPDATE OR DELETE ON "EntityDebtPayment" FOR EACH ROW EXECUTE FUNCTION "entity_debt_payment_guard"();

-- 2 · Movimientos del pago y de su contracargo ------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EntityDebtMovement" ADD COLUMN "debtPaymentId" INTEGER;
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_debtPaymentId_fkey" FOREIGN KEY ("debtPaymentId") REFERENCES "EntityDebtPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "EntityDebtMovement_debtPaymentId_idx" ON "EntityDebtMovement"("debtPaymentId");
CREATE UNIQUE INDEX "EntityDebtMovement_debtId_debtPaymentId_kind_key" ON "EntityDebtMovement"("debtId", "debtPaymentId", "kind") WHERE "debtPaymentId" IS NOT NULL;

ALTER TABLE "EntityDebtMovement" DROP CONSTRAINT "EntityDebtMovement_kind_check";
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_kind_check" CHECK (
     ("kind" = 'PAYOUT_COLLECTION' AND "payoutId" IS NOT NULL AND "debtPaymentId" IS NULL AND "reason" IS NULL AND "explanation" IS NULL AND "actorUserId" IS NULL AND "invoiceId" IS NULL)
  OR ("kind" = 'FORGIVEN' AND "payoutId" IS NULL AND "debtPaymentId" IS NULL AND "reason" IS NOT NULL AND "reason" <> 'UNPAID_WRITE_OFF' AND "explanation" IS NOT NULL AND "actorUserId" IS NOT NULL)
  OR ("kind" = 'WRITTEN_OFF' AND "payoutId" IS NULL AND "debtPaymentId" IS NULL AND "reason" = 'UNPAID_WRITE_OFF' AND "explanation" IS NOT NULL AND "actorUserId" IS NOT NULL AND "invoiceId" IS NULL)
  OR ("kind" IN ('PANEL_PAYMENT', 'PANEL_PAYMENT_REVERSED') AND "debtPaymentId" IS NOT NULL AND "payoutId" IS NULL AND "reason" IS NULL AND "explanation" IS NULL AND "actorUserId" IS NULL AND "invoiceId" IS NULL)
);

-- 3 · El día del cobro entero, fijado al nacer (decisión 199) ---------------------------------------------------------------------------------------------------
-- Las deudas que ya existen lo toman del valor de hoy del motor de reglas, que es el que se les aplicaba: el final (23:59 de España) del día `debtFullCollectionDays`
-- desde su aviso, igual que `fullCollectionAt` antes de este sprint. Se rellena antes de cambiar la guarda, que después ya no deja tocarlo.
ALTER TABLE "EntityDebt" ADD COLUMN "originalFullCollectionAt" TIMESTAMP(3);
UPDATE "EntityDebt" d
   SET "originalFullCollectionAt" = ((date_trunc('day', (d."noticeAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid')
                                      + make_interval(days => (SELECT g."debtFullCollectionDays" FROM "GlobalConfig" g WHERE g."id" = 'GLOBAL'))
                                      + INTERVAL '23 hours 59 minutes') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC';
-- Si no hubiera motor de reglas (una base vacía no tiene deudas), el de partida: 60 días.
UPDATE "EntityDebt" d
   SET "originalFullCollectionAt" = ((date_trunc('day', (d."noticeAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid') + INTERVAL '60 days 23 hours 59 minutes') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC'
 WHERE d."originalFullCollectionAt" IS NULL;
-- Nunca antes del plazo con el que nació (lo mismo que hacía `fullCollectionAt`): un milisegundo después, que es el mismo día, así que se cobra entera desde el plazo.
UPDATE "EntityDebt" d SET "originalFullCollectionAt" = d."originalDueAt" + INTERVAL '1 millisecond' WHERE d."originalFullCollectionAt" <= d."originalDueAt";
ALTER TABLE "EntityDebt" ALTER COLUMN "originalFullCollectionAt" SET NOT NULL;
ALTER TABLE "EntityDebt" ADD CONSTRAINT "EntityDebt_full_collection_check" CHECK ("originalFullCollectionAt" > "originalDueAt");

-- La guarda de la deuda: lo pendiente es el importe menos sus movimientos, con su signo (un contracargo de un pago lo devuelve); el día del cobro entero no cambia.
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
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."origin" IS DISTINCT FROM OLD."origin"
     OR NEW."entityRefundChargeId" IS DISTINCT FROM OLD."entityRefundChargeId" OR NEW."chargebackCaseId" IS DISTINCT FROM OLD."chargebackCaseId"
     OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."originalCents" IS DISTINCT FROM OLD."originalCents"
     OR NEW."noticeAt" IS DISTINCT FROM OLD."noticeAt" OR NEW."originalDueAt" IS DISTINCT FROM OLD."originalDueAt"
     OR NEW."originalFullCollectionAt" IS DISTINCT FROM OLD."originalFullCollectionAt" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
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

-- La guarda de los movimientos: con signo; un pago no aplica más de lo que se cobró para esa deuda, y su vuelta atrás, solo de un pago contracargado y sin pasar de
-- lo que ese pago bajó de esa deuda.
CREATE OR REPLACE FUNCTION "entity_debt_movement_guard"() RETURNS trigger AS $$
DECLARE
  debt "EntityDebt";
  payment "EntityDebtPayment";
  moved INTEGER;
  collected INTEGER;
  paid INTEGER;
  reversed INTEGER;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Un movimiento de una deuda no se cambia ni se borra (EntityDebtMovement %).', OLD."id";
  END IF;
  SELECT * INTO debt FROM "EntityDebt" WHERE "id" = NEW."debtId" FOR UPDATE;
  IF debt."organizationId" IS DISTINCT FROM NEW."organizationId" THEN
    RAISE EXCEPTION 'El movimiento no es de la entidad de su deuda (EntityDebt %).', NEW."debtId";
  END IF;
  SELECT COALESCE(SUM(CASE WHEN m."kind" = 'PANEL_PAYMENT_REVERSED' THEN -m."amountCents" ELSE m."amountCents" END), 0) INTO moved FROM "EntityDebtMovement" m WHERE m."debtId" = NEW."debtId";
  IF NEW."kind" = 'PANEL_PAYMENT_REVERSED' THEN
    IF moved - NEW."amountCents" < 0 THEN
      RAISE EXCEPTION 'La deuda % quedaría por encima de su importe.', NEW."debtId";
    END IF;
  ELSIF moved + NEW."amountCents" > debt."originalCents" THEN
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
  IF NEW."debtPaymentId" IS NOT NULL THEN
    SELECT * INTO payment FROM "EntityDebtPayment" WHERE "id" = NEW."debtPaymentId";
    IF payment."organizationId" IS DISTINCT FROM NEW."organizationId" OR (payment."debtId" IS NOT NULL AND payment."debtId" <> NEW."debtId") THEN
      RAISE EXCEPTION 'El pago % no es de esta deuda (EntityDebt %).', NEW."debtPaymentId", NEW."debtId";
    END IF;
    IF NEW."kind" = 'PANEL_PAYMENT' THEN
      IF payment."status" <> 'COMPLETED' THEN
        RAISE EXCEPTION 'El pago % no está cobrado.', NEW."debtPaymentId";
      END IF;
      SELECT COALESCE(SUM(m."amountCents"), 0) INTO paid FROM "EntityDebtMovement" m WHERE m."debtPaymentId" = NEW."debtPaymentId" AND m."kind" = 'PANEL_PAYMENT';
      IF paid + NEW."amountCents" > payment."appliedCents" THEN
        RAISE EXCEPTION 'El pago % aplicaría más de lo que cobró para las deudas.', NEW."debtPaymentId";
      END IF;
    ELSE
      IF payment."status" <> 'CHARGEBACK' THEN
        RAISE EXCEPTION 'Solo se deshace un pago contracargado (EntityDebtPayment %).', NEW."debtPaymentId";
      END IF;
      SELECT COALESCE(SUM(m."amountCents"), 0) INTO paid FROM "EntityDebtMovement" m WHERE m."debtPaymentId" = NEW."debtPaymentId" AND m."debtId" = NEW."debtId" AND m."kind" = 'PANEL_PAYMENT';
      SELECT COALESCE(SUM(m."amountCents"), 0) INTO reversed FROM "EntityDebtMovement" m WHERE m."debtPaymentId" = NEW."debtPaymentId" AND m."debtId" = NEW."debtId" AND m."kind" = 'PANEL_PAYMENT_REVERSED';
      IF reversed + NEW."amountCents" > paid THEN
        RAISE EXCEPTION 'El contracargo del pago % devolvería a la deuda % más de lo que el pago le bajó.', NEW."debtPaymentId", NEW."debtId";
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 4 · «Descontad toda la deuda» (decisión 202) -----------------------------------------------------------------------------------------------------------------
ALTER TABLE "Organization" ADD COLUMN "debtFullDeductionAt" TIMESTAMP(3), ADD COLUMN "debtFullDeductionById" TEXT;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_debtFullDeductionById_fkey" FOREIGN KEY ("debtFullDeductionById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_debt_full_deduction_check" CHECK ("debtFullDeductionById" IS NULL OR "debtFullDeductionAt" IS NOT NULL);

-- 5 · La suspensión por una deuda vencida se levanta sola al pagarla (decisión 206) --------------------------------------------------------------------------
-- Cuando la entidad paga toda su deuda vencida (desde el panel o descontada de una liquidación), la suspensión que KORUM puso por ella se levanta sin persona que
-- la levante: `liftedByDebtPayment` en lugar de `liftedById`. Solo una suspensión por deuda vencida.
ALTER TABLE "OrganizationSuspension" ADD COLUMN "liftedByDebtPayment" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OrganizationSuspension" DROP CONSTRAINT "OrganizationSuspension_lift_check";
ALTER TABLE "OrganizationSuspension" ADD CONSTRAINT "OrganizationSuspension_lift_check" CHECK (
  (("liftedAt" IS NULL AND "liftedById" IS NULL AND NOT "liftedByDebtPayment") OR ("liftedAt" IS NOT NULL AND ("liftedById" IS NOT NULL) <> "liftedByDebtPayment"))
  AND ("liftNote" IS NULL OR ("liftedAt" IS NOT NULL AND char_length("liftNote") <= 1000))
  AND (NOT "liftedByDebtPayment" OR "reason" = 'OVERDUE_DEBT')
);

-- `search_path` fijo, con pg_temp al final, en las funciones nuevas y en las redefinidas (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['entity_debt_payment_guard()', 'entity_debt_guard()', 'entity_debt_movement_guard()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
