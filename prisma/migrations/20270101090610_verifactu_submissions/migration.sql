-- Sprint 5.23 · Veri*factu (decisiones 246 a 249): envío directo a la AEAT por lotes, con un interruptor apagado por defecto.

-- 1 · Cada envío de registros a la AEAT ----------------------------------------------------------------------------------------------------------------------
CREATE TABLE "VerifactuSubmission" (
    "id" SERIAL NOT NULL,
    "environment" "VerifactuEnvironment" NOT NULL,
    "recordCount" INTEGER NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "respondedAt" TIMESTAMP(3),
    "outcome" "VerifactuSubmissionOutcome",
    "csv" TEXT,
    "waitSeconds" INTEGER,
    "errorCode" TEXT,
    "errorText" TEXT,
    CONSTRAINT "VerifactuSubmission_pkey" PRIMARY KEY ("id"),
    -- Hasta 1.000 registros por envío (art. 16.2 de la Orden HAC/1177/2024); el tiempo de espera nunca es negativo; un envío con resultado tiene su momento.
    CONSTRAINT "VerifactuSubmission_records_check" CHECK ("recordCount" BETWEEN 1 AND 1000),
    CONSTRAINT "VerifactuSubmission_wait_check" CHECK ("waitSeconds" IS NULL OR "waitSeconds" >= 0),
    CONSTRAINT "VerifactuSubmission_outcome_check" CHECK (("outcome" IS NULL) = ("respondedAt" IS NULL))
);
CREATE INDEX "VerifactuSubmission_environment_id_idx" ON "VerifactuSubmission"("environment", "id");

-- 2 · La factura, con su entorno, su último envío y el error de la AEAT ---------------------------------------------------------------------------------------
ALTER TABLE "Invoice" ADD COLUMN "verifactuEnvironment" "VerifactuEnvironment";
ALTER TABLE "Invoice" ADD COLUMN "verifactuSubmissionId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN "verifactuErrorCode" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "verifactuErrorText" TEXT;
-- Última consulta a la AEAT de un envío de resultado desconocido: las consultas van por turno y una factura que la AEAT tiene con otra huella no tapa a las demás.
ALTER TABLE "Invoice" ADD COLUMN "verifactuCheckedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ALTER COLUMN "verifactuQrUrl" DROP NOT NULL;
ALTER TABLE "Invoice" ALTER COLUMN "verifactuStatus" SET DEFAULT 'NOT_SUBMITTED';
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_verifactuSubmissionId_fkey" FOREIGN KEY ("verifactuSubmissionId") REFERENCES "VerifactuSubmission"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Invoice_verifactuStatus_id_idx" ON "Invoice"("verifactuStatus", "id");
CREATE INDEX "Invoice_verifactuSubmissionId_idx" ON "Invoice"("verifactuSubmissionId");

-- 3 · La guarda de la migración `20270101090100_korum_panel_payments`, con el entorno entre lo que una factura emitida ya no cambia y con el registro en la
-- AEAT como algo definitivo: aceptada, aceptada con errores o rechazada, ya no cambia de estado (la subsanación es otro registro, en el 6.1). Se pone antes
-- del relleno, sin apartar la guarda: lo único que admite de más es que una factura sin entorno (las anteriores, del simulador) quite su QR y deje un estado
-- que no venía de la AEAT. Con las comprobaciones del punto 4, una factura sin entorno ya no tiene QR ni otro estado que «sin enviar», así que no vuelve a pasar.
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
     OR (NEW."verifactuQrUrl" IS DISTINCT FROM OLD."verifactuQrUrl" AND NOT (OLD."verifactuEnvironment" IS NULL AND NEW."verifactuQrUrl" IS NULL))
     OR NEW."verifactuEnvironment" IS DISTINCT FROM OLD."verifactuEnvironment"
     OR NEW."issuedAt" IS DISTINCT FROM OLD."issuedAt"
     OR (OLD."purgedAt" IS NOT NULL AND NEW."purgedAt" IS DISTINCT FROM OLD."purgedAt") THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: la factura % ya está emitida', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."verifactuEnvironment" IS NOT NULL AND OLD."verifactuStatus" IN ('ACCEPTED', 'ACCEPTED_WITH_ERRORS', 'REJECTED') AND NEW."verifactuStatus" IS DISTINCT FROM OLD."verifactuStatus" THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: el registro de la factura % en la AEAT ya está resuelto', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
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

-- `search_path` fijo, con pg_temp al final, en la función redefinida (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde.
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, '"Invoice_immutable_guard"()', v_schema);
END
$$;

-- 4 · Las facturas anteriores nunca se enviaron a la AEAT (solo había un simulador y no hay cobros reales hasta el 6.1): quedan «sin enviar», sin QR. Su QR
-- apuntaba al entorno real de la AEAT con un NIF de pruebas.
UPDATE "Invoice" SET "verifactuStatus" = 'NOT_SUBMITTED', "verifactuQrUrl" = NULL, "sentAt" = NULL;

-- Una factura «sin enviar» no tiene entorno ni QR; cualquier otra tiene los dos.
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_verifactu_environment_check" CHECK (("verifactuEnvironment" IS NULL) = ("verifactuStatus" = 'NOT_SUBMITTED'));
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_verifactu_qr_check" CHECK (("verifactuQrUrl" IS NULL) = ("verifactuEnvironment" IS NULL));

-- Sin proveedor de facturación (decisión 247): sus ajustes y su clave cifrada salen del catálogo de la consola y también de la base, para que ninguna rotación
-- de claves los vuelva a cifrar sin que la consola pueda quitarlos.
DELETE FROM "PlatformSetting" WHERE "key" IN ('invoicing.provider', 'invoicing.series');
DELETE FROM "PlatformSecret" WHERE "key" = 'invoicing.apiKey';
