-- Sprint 5.20c4 · Pagar a KORUM desde el panel algo que no es una deuda (N58, N81; decisiones 198 y 232 a 235).
--
-- 1. **Servicios pedidos** (`KorumServiceRequest`, referencia `SV-n`, decisiones 233 y 234): el Super-Admin pide a una entidad un pago con su concepto y su importe
--    sin IVA; el 21 % va encima. No es una deuda: queda pendiente hasta que la entidad lo paga o el Super-Admin lo retira, sin plazo, sin descontarse de las
--    liquidaciones y sin impedir publicar. Lo que define el servicio no cambia: para cambiarlo, se retira y se pide otro.
-- 2. **Para qué es cada pago desde el panel** (`EntityDebtPayment.purpose`, pedido `KE`): una deuda (Sprint 5.20c2), una aportación voluntaria a KORUM (decisión
--    232: sin IVA ni factura) o un servicio pedido (con su IVA y su factura completa al cobrarse). Mismo camino de cobro, de devolución de lo que sobra y de
--    contracargo; solo cambian los asientos.
-- 3. **N81 (decisión 235):** un pago de «todas» las deudas guarda las que se enseñaron al pagar (`shownDebtIds`) y solo baja esas; lo demás se devuelve.
-- 4. **La factura de un servicio** se liga a su pago (`Invoice.entityDebtPaymentId`), también su rectificativa si el banco lo devuelve.

-- 1 · Servicios pedidos --------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "KorumServiceRequest" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "concept" TEXT NOT NULL,
    "baseCents" INTEGER NOT NULL,
    "vatCents" INTEGER NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "status" "KorumServiceRequestStatus" NOT NULL DEFAULT 'OPEN',
    "createdById" TEXT,
    "paidAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "withdrawnById" TEXT,
    "withdrawExplanation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KorumServiceRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KorumServiceRequest_concept_check" CHECK (char_length(btrim("concept")) BETWEEN 3 AND 200 AND "concept" !~ '[\r\n]'),
    -- De 1 € a 100.000 € sin IVA; el IVA, el 21 % encima redondeado al céntimo como `vatOnTopOf`; el total, la suma.
    CONSTRAINT "KorumServiceRequest_amounts_check" CHECK (
      "baseCents" BETWEEN 100 AND 10000000 AND "vatCents" = ("baseCents" * 21 + 50) / 100 AND "totalCents" = "baseCents" + "vatCents"
    ),
    CONSTRAINT "KorumServiceRequest_status_check" CHECK (
         ("status" = 'OPEN' AND "paidAt" IS NULL AND "withdrawnAt" IS NULL AND "withdrawnById" IS NULL AND "withdrawExplanation" IS NULL)
      OR ("status" = 'PAID' AND "paidAt" IS NOT NULL AND "withdrawnAt" IS NULL AND "withdrawnById" IS NULL AND "withdrawExplanation" IS NULL)
      OR ("status" = 'WITHDRAWN' AND "paidAt" IS NULL AND "withdrawnAt" IS NOT NULL AND "withdrawExplanation" IS NOT NULL AND char_length("withdrawExplanation") BETWEEN 1 AND 1000)
    )
);

CREATE INDEX "KorumServiceRequest_organizationId_status_idx" ON "KorumServiceRequest"("organizationId", "status");
CREATE INDEX "KorumServiceRequest_status_id_idx" ON "KorumServiceRequest"("status", "id");
ALTER TABLE "KorumServiceRequest" ADD CONSTRAINT "KorumServiceRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "KorumServiceRequest" ADD CONSTRAINT "KorumServiceRequest_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "KorumServiceRequest" ADD CONSTRAINT "KorumServiceRequest_withdrawnById_fkey" FOREIGN KEY ("withdrawnById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2 · Para qué es cada pago desde el panel --------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EntityDebtPayment" ADD COLUMN "purpose" "EntityPaymentPurpose" NOT NULL DEFAULT 'DEBT';
ALTER TABLE "EntityDebtPayment" ADD COLUMN "serviceRequestId" INTEGER;
ALTER TABLE "EntityDebtPayment" ADD COLUMN "shownDebtIds" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_serviceRequestId_fkey" FOREIGN KEY ("serviceRequestId") REFERENCES "KorumServiceRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "EntityDebtPayment_serviceRequestId_idx" ON "EntityDebtPayment"("serviceRequestId");
CREATE INDEX "EntityDebtPayment_purpose_status_idx" ON "EntityDebtPayment"("purpose", "status");
-- Una deuda elegida no lleva lista; una aportación o un servicio no llevan deuda ni lista; solo un servicio lleva su petición.
ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_purpose_check" CHECK (
     ("purpose" = 'DEBT' AND "serviceRequestId" IS NULL AND ("debtId" IS NULL OR cardinality("shownDebtIds") = 0))
  OR ("purpose" = 'VOLUNTARY' AND "serviceRequestId" IS NULL AND "debtId" IS NULL AND cardinality("shownDebtIds") = 0)
  OR ("purpose" = 'SERVICE' AND "serviceRequestId" IS NOT NULL AND "debtId" IS NULL AND cardinality("shownDebtIds") = 0)
);

-- Guarda propia de lo nuevo (la de siempre, `entity_debt_payment_guard`, sigue igual): para qué es el pago no cambia; un pago nuevo de «todas» las deudas dice
-- cuáles se enseñaron, todas de su entidad; una aportación va de 5 € a 10.000 €; un servicio, de su entidad, pendiente y por su total exacto, y nunca con la
-- entidad ya cerrada.
CREATE OR REPLACE FUNCTION "entity_debt_payment_purpose_guard"() RETURNS trigger AS $$
DECLARE
  request "KorumServiceRequest";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."purpose" IS DISTINCT FROM OLD."purpose" OR NEW."serviceRequestId" IS DISTINCT FROM OLD."serviceRequestId" OR NEW."shownDebtIds" IS DISTINCT FROM OLD."shownDebtIds" THEN
      RAISE EXCEPTION 'Para qué es el pago % no cambia.', OLD."id";
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."purpose" = 'DEBT' THEN
    IF NEW."debtId" IS NULL AND cardinality(NEW."shownDebtIds") = 0 THEN
      RAISE EXCEPTION 'Un pago de todas las deudas dice cuáles se enseñaron al pagar.';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(NEW."shownDebtIds") AS shown(id) WHERE NOT EXISTS (SELECT 1 FROM "EntityDebt" d WHERE d."id" = shown.id AND d."organizationId" = NEW."organizationId")) THEN
      RAISE EXCEPTION 'El pago enseña una deuda que no es de su entidad.';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM "Organization" o WHERE o."id" = NEW."organizationId" AND o."archivedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Una entidad cerrada no paga a KORUM desde el panel.';
  END IF;
  IF NEW."purpose" = 'VOLUNTARY' THEN
    IF NEW."amountCents" < 500 OR NEW."amountCents" > 1000000 THEN
      RAISE EXCEPTION 'Una aportación voluntaria va de 5 € a 10.000 €.';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO request FROM "KorumServiceRequest" WHERE "id" = NEW."serviceRequestId";
  IF request."organizationId" IS DISTINCT FROM NEW."organizationId" OR request."status" <> 'OPEN' OR request."totalCents" <> NEW."amountCents" THEN
    RAISE EXCEPTION 'El pago no es el de un servicio pendiente de su entidad por su total (KorumServiceRequest %).', NEW."serviceRequestId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtPayment_purpose_guard" BEFORE INSERT OR UPDATE ON "EntityDebtPayment" FOR EACH ROW EXECUTE FUNCTION "entity_debt_payment_purpose_guard"();

-- Solo un pago de deudas baja deudas, y solo las que se enseñaron al pagar si las dice (N81, decisión 235). Un pago anterior a esta migración no las dice y sigue
-- como antes.
CREATE OR REPLACE FUNCTION "entity_debt_movement_payment_purpose"() RETURNS trigger AS $$
DECLARE
  payment "EntityDebtPayment";
BEGIN
  IF NEW."debtPaymentId" IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO payment FROM "EntityDebtPayment" WHERE "id" = NEW."debtPaymentId";
  IF payment."purpose" <> 'DEBT' THEN
    RAISE EXCEPTION 'El pago % no es de deudas: no mueve ninguna (EntityDebt %).', NEW."debtPaymentId", NEW."debtId";
  END IF;
  IF NEW."kind" = 'PANEL_PAYMENT' AND cardinality(payment."shownDebtIds") > 0 AND NOT (NEW."debtId" = ANY (payment."shownDebtIds")) THEN
    RAISE EXCEPTION 'El pago % no enseñaba la deuda % al pagar.', NEW."debtPaymentId", NEW."debtId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtMovement_payment_purpose" BEFORE INSERT ON "EntityDebtMovement" FOR EACH ROW EXECUTE FUNCTION "entity_debt_movement_payment_purpose"();

-- La guarda del servicio pedido: no se borra; lo que lo define no cambia; pendiente → pagado (con su pago cobrado por el total), pendiente → retirado, y
-- pagado → pendiente solo si el banco devolvió ese pago (contracargo). Se pide solo a una entidad que no está cerrada.
CREATE OR REPLACE FUNCTION "korum_service_request_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un servicio pedido no se borra (KorumServiceRequest %).', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'Un servicio pedido nace pendiente.';
    END IF;
    IF EXISTS (SELECT 1 FROM "Organization" o WHERE o."id" = NEW."organizationId" AND o."archivedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'A una entidad cerrada no se le pide un servicio.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."concept" IS DISTINCT FROM OLD."concept" OR NEW."baseCents" IS DISTINCT FROM OLD."baseCents"
     OR NEW."vatCents" IS DISTINCT FROM OLD."vatCents" OR NEW."totalCents" IS DISTINCT FROM OLD."totalCents" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR (NEW."createdById" IS DISTINCT FROM OLD."createdById" AND NEW."createdById" IS NOT NULL)
     OR (OLD."withdrawnAt" IS NOT NULL AND (NEW."withdrawnAt" IS DISTINCT FROM OLD."withdrawnAt" OR NEW."withdrawExplanation" IS DISTINCT FROM OLD."withdrawExplanation"
         OR (NEW."withdrawnById" IS DISTINCT FROM OLD."withdrawnById" AND NEW."withdrawnById" IS NOT NULL))) THEN
    RAISE EXCEPTION 'El servicio pedido % no se edita: se retira y se pide otro.', OLD."id";
  END IF;
  IF NEW."status" IS NOT DISTINCT FROM OLD."status" THEN
    RETURN NEW;
  END IF;
  IF OLD."status" = 'OPEN' AND NEW."status" = 'PAID' THEN
    IF NOT EXISTS (SELECT 1 FROM "EntityDebtPayment" p WHERE p."serviceRequestId" = OLD."id" AND p."purpose" = 'SERVICE' AND p."status" = 'COMPLETED' AND p."appliedCents" = OLD."totalCents") THEN
      RAISE EXCEPTION 'El servicio pedido % se da por pagado solo con su pago cobrado por su total.', OLD."id";
    END IF;
  ELSIF OLD."status" = 'PAID' AND NEW."status" = 'OPEN' THEN
    IF EXISTS (SELECT 1 FROM "EntityDebtPayment" p WHERE p."serviceRequestId" = OLD."id" AND p."purpose" = 'SERVICE' AND p."status" = 'COMPLETED' AND p."appliedCents" > 0) THEN
      RAISE EXCEPTION 'El servicio pedido % sigue pagado: solo vuelve a pendiente si el banco devolvió su pago.', OLD."id";
    END IF;
  ELSIF NOT (OLD."status" = 'OPEN' AND NEW."status" = 'WITHDRAWN') THEN
    RAISE EXCEPTION 'El servicio pedido % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "KorumServiceRequest_guard" BEFORE INSERT OR UPDATE OR DELETE ON "KorumServiceRequest" FOR EACH ROW EXECUTE FUNCTION "korum_service_request_guard"();

-- 3 · La factura de un servicio, ligada a su pago ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "Invoice" ADD COLUMN "entityDebtPaymentId" INTEGER;
CREATE INDEX "Invoice_entityDebtPaymentId_idx" ON "Invoice"("entityDebtPaymentId");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_entityDebtPaymentId_fkey" FOREIGN KEY ("entityDebtPaymentId") REFERENCES "EntityDebtPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- La misma guarda de la migración `20261228090100_entity_breach_debts`, con el pago entre lo que una factura emitida ya no cambia.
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
     OR NEW."entityDebtId" IS DISTINCT FROM OLD."entityDebtId" OR NEW."entityDebtPaymentId" IS DISTINCT FROM OLD."entityDebtPaymentId"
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

-- Solo el pago de un servicio lleva factura, y siempre de su misma entidad.
CREATE OR REPLACE FUNCTION "invoice_debt_payment_guard"() RETURNS trigger AS $$
BEGIN
  IF NEW."entityDebtPaymentId" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "EntityDebtPayment" p WHERE p."id" = NEW."entityDebtPaymentId" AND p."organizationId" = NEW."organizationId" AND p."purpose" = 'SERVICE'
     ) THEN
    RAISE EXCEPTION 'La factura no es del pago de un servicio de su entidad (EntityDebtPayment %).', NEW."entityDebtPaymentId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Invoice_debt_payment_guard" BEFORE INSERT ON "Invoice" FOR EACH ROW EXECUTE FUNCTION "invoice_debt_payment_guard"();

-- `search_path` fijo, con pg_temp al final, en las funciones nuevas y en las redefinidas (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['entity_debt_payment_purpose_guard()', 'entity_debt_movement_payment_purpose()', 'korum_service_request_guard()', '"Invoice_immutable_guard"()', 'invoice_debt_payment_guard()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
