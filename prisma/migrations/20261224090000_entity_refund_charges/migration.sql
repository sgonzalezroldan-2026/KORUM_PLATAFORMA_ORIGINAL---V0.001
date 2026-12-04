-- Sprint 5.20b2 · La entidad paga las devoluciones que provoca: cancelación, cambio de fecha y vales en 14 días (N23; decisiones 63, 69, 70, 179, 180 y 184 a 186).
--
-- Cuando la entidad cancela o cambia la fecha de un evento o de una venta de vales, acorta la validez de unos vales o alguien devuelve sus vales en 14 días,
-- la plataforma sigue devolviendo el 100 % a quien compró, y la entidad paga a KORUM la gestión devuelta (con su IVA dentro, como se cobró) y el coste de la
-- pasarela de lo devuelto y de cada devolución (con su IVA encima). Si cancela KORUM por una suspensión, la entidad no paga.
--
-- 1. Cuentas nuevas: lo que la entidad debe a KORUM por esos cargos (`ORG_CHARGES_RECEIVABLE`, activo por entidad; aparte de lo reclamado tras un contracargo,
--    que tiene su propia conciliación) y lo que recupera KORUM del coste de devolver (`REFUND_FEES_RECOVERED`, ingreso). La gestión vuelve a
--    `KORUM_REVENUE_TICKET_FEE` y la pasarela a `GATEWAY_FEES_RECOVERED`, cada una con su cuota de IVA. Asiento nuevo `ENTITY_REFUND_CHARGE`.
-- 2. El coste de PAYCOMET de cada cobro se partía en un fijo y un porcentaje y se guardaba solo su suma: cada cobro guarda ahora su parte fija
--    (`gatewayFixedCents`). Al devolver solo una parte (lo no gastado de unos vales), la entidad paga el fijo entero y el porcentaje en proporción a lo
--    devuelto (decisión 185). Los cobros anteriores lo dejan vacío y se calcula con la tarifa de su entidad, sin pasar de lo asentado.
-- 3. Un cargo por venta (`EntityRefundCharge`): nace una sola vez, al liquidar la venta (y se descuenta de lo que queda), al terminar de devolverse una venta que
--    se queda sin dinero (todo es deuda) o cuando el cargo se come todo lo que queda y la plataforma la cierra sola (decisión 184). Guarda sus importes,
--    lo descontado y lo que queda como deuda, y no se retoca ni se borra. Su factura completa lo enlaza.
-- 4. La liquidación de una venta que se cierra por el cargo (decisión 184) no entrega nada a la entidad: neto 0, sin quién la pidió ni la confirmación del
--    destino, con la marca `closedByChargeAt`. La base solo la aprueba así con neto 0 y con el cargo de esa misma liquidación ya escrito.

-- 1 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TYPE "LedgerAccount" ADD VALUE 'ORG_CHARGES_RECEIVABLE';
ALTER TYPE "LedgerAccount" ADD VALUE 'REFUND_FEES_RECOVERED';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_REFUND_CHARGE';
ALTER TYPE "InvoiceLineKind" ADD VALUE 'REFUNDED_DIGITAL_FEE';
ALTER TYPE "InvoiceLineKind" ADD VALUE 'REFUNDED_GATEWAY_FEE';
ALTER TYPE "InvoiceLineKind" ADD VALUE 'REFUND_COST';

-- 2 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "Contribution" ADD COLUMN "gatewayFixedCents" INTEGER;
ALTER TABLE "Contribution" ADD CONSTRAINT "Contribution_gateway_fixed_check" CHECK ("gatewayFixedCents" IS NULL OR "gatewayFixedCents" >= 0);

-- 3 ---------------------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "EntityRefundCharge" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "initiativeId" INTEGER NOT NULL,
    "payoutId" INTEGER,
    "refunds" INTEGER NOT NULL,
    "digitalFeeCents" INTEGER NOT NULL,
    "digitalFeeVatCents" INTEGER NOT NULL,
    "gatewayCents" INTEGER NOT NULL,
    "gatewayVatCents" INTEGER NOT NULL,
    "refundCostCents" INTEGER NOT NULL,
    "refundCostVatCents" INTEGER NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "deductedCents" INTEGER NOT NULL,
    "debtCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EntityRefundCharge_pkey" PRIMARY KEY ("id"),
    -- La gestión lleva su IVA dentro; la pasarela y el coste de devolver, encima. Lo descontado de la venta y la deuda suman el cargo, y solo se descuenta
    -- algo de una liquidación.
    CONSTRAINT "EntityRefundCharge_amounts_check" CHECK (
          "refunds" >= 0 AND "digitalFeeCents" >= 0 AND "digitalFeeVatCents" >= 0 AND "digitalFeeVatCents" <= "digitalFeeCents"
      AND "gatewayCents" >= 0 AND "gatewayVatCents" >= 0 AND "refundCostCents" >= 0 AND "refundCostVatCents" >= 0
      AND "totalCents" = "digitalFeeCents" + "gatewayCents" + "gatewayVatCents" + "refundCostCents" + "refundCostVatCents"
      AND "deductedCents" >= 0 AND "debtCents" >= 0 AND "deductedCents" + "debtCents" = "totalCents"
      AND ("payoutId" IS NOT NULL OR "deductedCents" = 0)
    )
);
CREATE UNIQUE INDEX "EntityRefundCharge_initiativeId_key" ON "EntityRefundCharge"("initiativeId");
CREATE UNIQUE INDEX "EntityRefundCharge_payoutId_key" ON "EntityRefundCharge"("payoutId");
CREATE INDEX "EntityRefundCharge_organizationId_id_idx" ON "EntityRefundCharge"("organizationId", "id");
ALTER TABLE "EntityRefundCharge" ADD CONSTRAINT "EntityRefundCharge_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityRefundCharge" ADD CONSTRAINT "EntityRefundCharge_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityRefundCharge" ADD CONSTRAINT "EntityRefundCharge_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "EscrowPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Un cargo es de su iniciativa y de su entidad, y la liquidación de la que se descuenta, de esa misma iniciativa. Una vez escrito no cambia ni se borra: lo que
-- la entidad pague después (Sprint 5.20c) se lleva en el libro mayor.
CREATE FUNCTION "entity_refund_charge_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Un cargo a la entidad no se cambia ni se borra (EntityRefundCharge %).', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "Initiative" i WHERE i."id" = NEW."initiativeId" AND i."organizationId" = NEW."organizationId") THEN
    RAISE EXCEPTION 'El cargo no es de la entidad de su iniciativa (%).', NEW."initiativeId" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."payoutId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "EscrowPayout" p WHERE p."id" = NEW."payoutId" AND p."initiativeId" = NEW."initiativeId") THEN
    RAISE EXCEPTION 'El cargo se descuenta de la liquidación de otra iniciativa (%).', NEW."payoutId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityRefundCharge_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "EntityRefundCharge"
  FOR EACH ROW
  EXECUTE FUNCTION "entity_refund_charge_guard"();

-- La factura completa del cargo a la entidad lo identifica. La misma guarda de la migración `20261223090000_invoices_simplified_and_lines`, con el cargo
-- entre lo que una factura emitida ya no cambia.
ALTER TABLE "Invoice" ADD COLUMN "entityRefundChargeId" INTEGER;
CREATE INDEX "Invoice_entityRefundChargeId_idx" ON "Invoice"("entityRefundChargeId");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_entityRefundChargeId_fkey" FOREIGN KEY ("entityRefundChargeId") REFERENCES "EntityRefundCharge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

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

-- 4 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EscrowPayout" ADD COLUMN "closedByChargeAt" TIMESTAMP(3);

-- Neto 0 solo en la de una venta cerrada por el cargo, que no lleva quién la pidió, ni su confirmación, ni la marca de entrega automática.
ALTER TABLE "EscrowPayout" DROP CONSTRAINT "EscrowPayout_amounts_valid";
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_amounts_valid" CHECK ("korumFeeSettledCents" >= 0 AND ("netPaidCents" > 0 OR ("netPaidCents" = 0 AND "closedByChargeAt" IS NOT NULL)));
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_closed_by_charge_check"
  CHECK ("closedByChargeAt" IS NULL OR ("netPaidCents" = 0 AND "autoDeliveredAt" IS NULL AND "requestedById" IS NULL AND "purposeConfirmedAt" IS NULL AND "destinationType" = 'ORGANIZATION'));

-- La misma guarda de la migración `20261218090000_auto_delivery`, con la venta cerrada por el cargo: su marca entra en lo que no cambia después de aprobarse y
-- permite aprobar sin la confirmación del destino solo con neto 0 (no sale nada hacia la entidad) y con el cargo de esa misma liquidación ya escrito.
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
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."purposeConfirmedAt" IS NULL AND NEW."autoDeliveredAt" IS NULL AND NEW."closedByChargeAt" IS NULL THEN
    RAISE EXCEPTION 'La liquidación % no se aprueba sin la confirmación del destino del dinero.', OLD."id";
  END IF;
  -- Una venta cerrada por el cargo (decisión 184) no entrega nada: se aprueba sin confirmación solo con neto 0 y con el cargo que se descuenta de ella.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."closedByChargeAt" IS NOT NULL AND (
       NEW."netPaidCents" <> 0
    OR NOT EXISTS (SELECT 1 FROM "EntityRefundCharge" c WHERE c."payoutId" = NEW."id" AND c."initiativeId" = NEW."initiativeId" AND c."totalCents" > 0)
  ) THEN
    RAISE EXCEPTION 'La liquidación % no se cierra por el cargo: le queda dinero para la entidad o no tiene su cargo.', OLD."id";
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

-- `search_path` fijo, con pg_temp al final, en las funciones redefinidas y en la nueva (como desde el Sprint 5.10b): `CREATE OR REPLACE` deja una función sin
-- el que tenía, y estas leen otras tablas: no deben depender del de la conexión ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['escrow_payout_keep_history()', 'entity_refund_charge_guard()', '"Invoice_immutable_guard"()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
