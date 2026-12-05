-- Sprint 5.20c2b · Deudas del Fondo de actividades, umbrales de cada entidad y coste por devolución propio de cada entidad (N56, N57, N68; decisiones 187, 191,
-- 202, 205 y 207 a 209).

-- 1 · Umbrales de las deudas propios de la entidad (decisiones 205 y 209) -------------------------------------------------------------------------------------
-- En bloque: los cinco o ninguno (vacío = los del motor de reglas). Más o menos exigentes que los generales, según el riesgo de la entidad, pero nunca por debajo
-- del suelo de las condiciones para entidades (§7.6): al menos 15 días para pagar y al menos 30 hasta el cobro entero. El suelo vale también para los generales.
ALTER TABLE "Organization"
  ADD COLUMN "debtTermDays" INTEGER,
  ADD COLUMN "debtFullCollectionDays" INTEGER,
  ADD COLUMN "debtSmallCents" INTEGER,
  ADD COLUMN "debtInTermBps" INTEGER,
  ADD COLUMN "debtOverdueBps" INTEGER;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_debt_rules_check" CHECK (
  (    "debtTermDays" IS NULL AND "debtFullCollectionDays" IS NULL AND "debtSmallCents" IS NULL AND "debtInTermBps" IS NULL AND "debtOverdueBps" IS NULL)
  OR ( "debtTermDays" BETWEEN 15 AND 365
   AND "debtFullCollectionDays" >= 30 AND "debtFullCollectionDays" > "debtTermDays" AND "debtFullCollectionDays" <= 730
   AND "debtSmallCents" BETWEEN 0 AND 100000000
   AND "debtInTermBps" BETWEEN 0 AND 10000 AND "debtOverdueBps" BETWEEN "debtInTermBps" AND 10000)
);

ALTER TABLE "GlobalConfig" DROP CONSTRAINT "GlobalConfig_debt_rules_check";
-- Unos generales guardados por debajo del suelo suben a él antes de exigirlo: solo dan más tiempo a las entidades (nunca se endurecen) y las deudas que ya
-- existen conservan su plazo y su día del cobro entero (decisión 199).
UPDATE "GlobalConfig" SET
  "debtTermDays" = GREATEST("debtTermDays", 15),
  "debtFullCollectionDays" = GREATEST("debtFullCollectionDays", 30, GREATEST("debtTermDays", 15) + 1)
WHERE "debtTermDays" < 15 OR "debtFullCollectionDays" < 30;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_debt_rules_check" CHECK (
      "debtTermDays" BETWEEN 15 AND 365
  AND "debtFullCollectionDays" >= 30 AND "debtFullCollectionDays" > "debtTermDays" AND "debtFullCollectionDays" <= 730
  AND "debtSmallCents" BETWEEN 0 AND 100000000
  AND "debtInTermBps" BETWEEN 0 AND 10000 AND "debtOverdueBps" BETWEEN "debtInTermBps" AND 10000
);

-- 2 · Coste por devolución de PAYCOMET propio de la entidad (decisión 187) -----------------------------------------------------------------------------------
-- Vacío = el del motor de reglas. Es una tarifa: su cambio se avisa a la entidad. Mismo tope que el global.
ALTER TABLE "Organization" ADD COLUMN "refundFeeCents" INTEGER;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_refund_fee_check" CHECK ("refundFeeCents" IS NULL OR "refundFeeCents" BETWEEN 0 AND 100000);

-- 3 · Lo que la liquidación del Fondo descuenta para las deudas de la entidad (decisión 191 en el Fondo) ------------------------------------------------------
-- `amountCents` sigue siendo todo lo que sale del Fondo; de eso, `debtCollectedCents` va a las deudas y el resto a la cuenta de la entidad. Cada reparto guarda
-- su parte (`debtCents`), de los cobros más antiguos primero. Cuando la deuda se lo lleva todo, la plataforma la cierra sola, sin firmas (`closedByDebtAt`).
ALTER TABLE "ActivityFundPayout"
  ADD COLUMN "debtCollectedCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "closedByDebtAt" TIMESTAMP(3);
ALTER TABLE "ActivityFundPayout" ADD CONSTRAINT "ActivityFundPayout_debt_check" CHECK (
  "debtCollectedCents" BETWEEN 0 AND "amountCents" AND ("closedByDebtAt" IS NOT NULL) = ("debtCollectedCents" = "amountCents")
);

ALTER TABLE "ActivityFundSplit" ADD COLUMN "debtCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ActivityFundSplit" ADD CONSTRAINT "ActivityFundSplit_debt_check" CHECK ("debtCents" BETWEEN 0 AND "amountCents");

-- La guarda de la liquidación del Fondo (la última, del Sprint 5.19a2), con lo descontado de la deuda y su cierre fijados al crearla, y, al aprobarla, sus repartos
-- sumando exactamente lo que sale del Fondo y lo que se descuenta.
CREATE OR REPLACE FUNCTION "activity_fund_payout_keep_history"() RETURNS trigger AS $$
DECLARE
  v_amount INTEGER;
  v_debt INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una liquidación del Fondo de actividades no se borra (ActivityFundPayout %).', OLD."id";
  END IF;
  -- Una escritura que no cambia nada es el bloqueo de la fila (firmar, aprobar): siempre se permite.
  IF ROW(NEW.*) IS NOT DISTINCT FROM ROW(OLD.*) THEN
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."amountCents" IS DISTINCT FROM OLD."amountCents" OR NEW."purpose" IS DISTINCT FROM OLD."purpose"
     OR NEW."requestedById" IS DISTINCT FROM OLD."requestedById" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."autoDeliveredAt" IS DISTINCT FROM OLD."autoDeliveredAt"
     OR NEW."debtCollectedCents" IS DISTINCT FROM OLD."debtCollectedCents" OR NEW."closedByDebtAt" IS DISTINCT FROM OLD."closedByDebtAt"
     OR OLD."status" IN ('EXECUTED', 'CANCELLED')
     OR (OLD."destinationSplitId" IS NOT NULL AND NEW."destinationSplitId" IS DISTINCT FROM OLD."destinationSplitId") THEN
    RAISE EXCEPTION 'La liquidación del Fondo % ya no se puede cambiar.', OLD."id";
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" IN ('APPROVED', 'CANCELLED'))
    OR (OLD."status" = 'APPROVED' AND NEW."status" = 'PROCESSING')
    OR (OLD."status" = 'PROCESSING' AND NEW."status" IN ('FAILED', 'EXECUTED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" IN ('PROCESSING', 'EXECUTED'))
  ) THEN
    RAISE EXCEPTION 'La liquidación del Fondo % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' THEN
    SELECT COALESCE(SUM(s."amountCents"), 0), COALESCE(SUM(s."debtCents"), 0) INTO v_amount, v_debt FROM "ActivityFundSplit" s WHERE s."payoutId" = NEW."id";
    IF v_amount <> NEW."amountCents" OR v_debt <> NEW."debtCollectedCents" THEN
      RAISE EXCEPTION 'Los repartos de la liquidación del Fondo % no suman lo que sale del Fondo y lo que se descuenta de la deuda.', OLD."id";
    END IF;
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."autoDeliveredAt" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "ActivityFundSplit" s JOIN "Contribution" c ON c."id" = s."contributionId"
        WHERE s."payoutId" = NEW."id" AND c."status" = 'COMPLETED' AND c."createdAt" <= NEW."autoDeliveredAt" - INTERVAL '85 days'
  ) THEN
    RAISE EXCEPTION 'La liquidación del Fondo % no admite la entrega automática: ningún cobro suyo ha llegado al día 85.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- La guarda de cada reparto (la del Sprint 4.2f), con su parte para la deuda fijada al crearlo. Un reparto que la deuda se lleva entero no se envía a PAYCOMET: se da
-- por hecho al aprobar, sin código de reparto; uno que envía algo solo se da por hecho con el código que devuelve PAYCOMET.
CREATE OR REPLACE FUNCTION "activity_fund_split_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un reparto del Fondo de actividades no se borra (ActivityFundSplit %).', OLD."id";
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."payoutId" IS DISTINCT FROM OLD."payoutId" OR NEW."sponsorId" IS DISTINCT FROM OLD."sponsorId" OR NEW."contributionId" IS DISTINCT FROM OLD."contributionId"
       OR NEW."amountCents" IS DISTINCT FROM OLD."amountCents" OR NEW."debtCents" IS DISTINCT FROM OLD."debtCents" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
       OR OLD."status" = 'DONE' THEN
      RAISE EXCEPTION 'El reparto del Fondo % solo cambia su envío, y no después de hecho.', OLD."id";
    END IF;
    IF NEW."debtCents" = NEW."amountCents" AND NEW."status" IN ('SENDING', 'FAILED') THEN
      RAISE EXCEPTION 'El reparto del Fondo % va entero a la deuda de la entidad: no se envía.', OLD."id";
    END IF;
    IF NEW."status" = 'DONE' AND NEW."splitAuthCode" IS NULL AND NEW."debtCents" <> NEW."amountCents" THEN
      RAISE EXCEPTION 'El reparto del Fondo % solo se da por hecho con el código de PAYCOMET.', OLD."id";
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "ActivityFundPayout" p JOIN "Sponsor" s ON s."organizationId" = p."organizationId" JOIN "Contribution" c ON c."sponsorId" = s."id"
    WHERE p."id" = NEW."payoutId" AND s."id" = NEW."sponsorId" AND c."id" = NEW."contributionId"
  ) THEN
    RAISE EXCEPTION 'El reparto del Fondo % no casa liquidación, comercio y cobro.', NEW."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 4 · Cada deuda baja también con la liquidación del Fondo ----------------------------------------------------------------------------------------------------
ALTER TABLE "EntityDebtMovement" ADD COLUMN "fundPayoutId" INTEGER;
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_fundPayoutId_fkey" FOREIGN KEY ("fundPayoutId") REFERENCES "ActivityFundPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "EntityDebtMovement_debtId_fundPayoutId_key" ON "EntityDebtMovement"("debtId", "fundPayoutId");
CREATE INDEX "EntityDebtMovement_fundPayoutId_idx" ON "EntityDebtMovement"("fundPayoutId");

ALTER TABLE "EntityDebtMovement" DROP CONSTRAINT "EntityDebtMovement_kind_check";
ALTER TABLE "EntityDebtMovement" ADD CONSTRAINT "EntityDebtMovement_kind_check" CHECK (
     ("kind" = 'PAYOUT_COLLECTION' AND ("payoutId" IS NOT NULL) <> ("fundPayoutId" IS NOT NULL) AND "debtPaymentId" IS NULL AND "reason" IS NULL AND "explanation" IS NULL AND "actorUserId" IS NULL AND "invoiceId" IS NULL)
  OR ("kind" = 'FORGIVEN' AND "payoutId" IS NULL AND "fundPayoutId" IS NULL AND "debtPaymentId" IS NULL AND "reason" IS NOT NULL AND "reason" <> 'UNPAID_WRITE_OFF' AND "explanation" IS NOT NULL AND "actorUserId" IS NOT NULL)
  OR ("kind" = 'WRITTEN_OFF' AND "payoutId" IS NULL AND "fundPayoutId" IS NULL AND "debtPaymentId" IS NULL AND "reason" = 'UNPAID_WRITE_OFF' AND "explanation" IS NOT NULL AND "actorUserId" IS NOT NULL AND "invoiceId" IS NULL)
  OR ("kind" IN ('PANEL_PAYMENT', 'PANEL_PAYMENT_REVERSED') AND "debtPaymentId" IS NOT NULL AND "payoutId" IS NULL AND "fundPayoutId" IS NULL AND "reason" IS NULL AND "explanation" IS NULL AND "actorUserId" IS NULL AND "invoiceId" IS NULL)
);

-- La guarda de los movimientos (la última, del Sprint 5.20c2), con la liquidación del Fondo como la de campaña: aprobada, de la entidad y sin descontar más de lo
-- que dice.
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
  IF NEW."fundPayoutId" IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM "ActivityFundPayout" p WHERE p."id" = NEW."fundPayoutId" AND p."organizationId" = NEW."organizationId" AND p."status" IN ('APPROVED', 'PROCESSING', 'EXECUTED')) THEN
      RAISE EXCEPTION 'Lo descontado no es de una liquidación del Fondo aprobada de la entidad (ActivityFundPayout %).', NEW."fundPayoutId";
    END IF;
    SELECT COALESCE(SUM(m."amountCents"), 0) INTO collected FROM "EntityDebtMovement" m WHERE m."fundPayoutId" = NEW."fundPayoutId";
    IF collected + NEW."amountCents" > (SELECT p."debtCollectedCents" FROM "ActivityFundPayout" p WHERE p."id" = NEW."fundPayoutId") THEN
      RAISE EXCEPTION 'La liquidación del Fondo % descontaría más deuda de la que dice.', NEW."fundPayoutId";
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

-- La suspensión por una deuda vencida es siempre de toda la entidad (decisión 207): la que deja liquidar es la de toda la entidad. Se comprueba al crearla, no
-- con un CHECK: hasta este sprint la consola dejaba suspender una sola campaña por ese motivo y el historial de suspensiones no se puede cambiar ni borrar (una
-- anterior así sigue como estaba y se levanta al pagar, como desde el Sprint 5.20c2).
CREATE OR REPLACE FUNCTION "organization_suspension_overdue_debt_scope"() RETURNS trigger AS $$
BEGIN
  IF NEW."reason" = 'OVERDUE_DEBT' AND NEW."initiativeId" IS NOT NULL THEN
    RAISE EXCEPTION 'KORUM_SCOPE: la suspensión por una deuda vencida es siempre de toda la entidad (organización %)', NEW."organizationId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "OrganizationSuspension_overdue_debt_scope"
  BEFORE INSERT ON "OrganizationSuspension"
  FOR EACH ROW EXECUTE FUNCTION "organization_suspension_overdue_debt_scope"();

-- `search_path` fijo, con pg_temp al final, en las funciones redefinidas (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['activity_fund_payout_keep_history()', 'activity_fund_split_keep_history()', 'entity_debt_movement_guard()', 'organization_suspension_overdue_debt_scope()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
