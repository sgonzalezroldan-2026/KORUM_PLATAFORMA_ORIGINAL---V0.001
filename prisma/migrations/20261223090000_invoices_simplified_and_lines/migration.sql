-- Sprint 5.20b (N5, N41; decisiones 21, 50, 181 a 183): facturas completas con líneas, factura simplificada en el recibo y sus rectificativas,
-- domicilio fiscal de la entidad y conservación de 6 años.

-- Alertas nuevas de la consola.
ALTER TYPE "OpsAlertType" ADD VALUE 'INVOICE_PENDING';
ALTER TYPE "OpsAlertType" ADD VALUE 'INVOICE_RECIPIENT_INCOMPLETE';

-- Domicilio fiscal de la entidad (calle y número).
ALTER TABLE "Organization" ADD COLUMN "fiscalAddress" TEXT;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_fiscalAddress_check" CHECK ("fiscalAddress" IS NULL OR char_length("fiscalAddress") BETWEEN 5 AND 200);

-- Factura: simplificada sin destinatario, compra a la que pertenece, domicilio del destinatario y borrado al cumplir su plazo.
ALTER TABLE "Invoice" ALTER COLUMN "recipientName" DROP NOT NULL;
ALTER TABLE "Invoice" ADD COLUMN "contributionId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN "recipientAddress" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "issuerAddress" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "purgedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Una simplificada puede tener varias rectificativas (cada devolución parcial de unos vales): deja de ser única.
DROP INDEX "Invoice_rectifiesInvoiceId_key";
CREATE INDEX "Invoice_rectifiesInvoiceId_idx" ON "Invoice"("rectifiesInvoiceId");
CREATE INDEX "Invoice_contributionId_idx" ON "Invoice"("contributionId");
CREATE INDEX "Invoice_payoutId_idx" ON "Invoice"("payoutId");
CREATE INDEX "Invoice_series_id_idx" ON "Invoice"("series", "id");
CREATE INDEX "Invoice_organizationId_id_idx" ON "Invoice"("organizationId", "id");

ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_invoiceType_check";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_invoiceType_check" CHECK ("invoiceType" IN ('F1', 'F2', 'R1', 'R5'));
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_rectification_check";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_rectification_check" CHECK (("invoiceType" IN ('R1', 'R5')) = ("rectifiesInvoiceId" IS NOT NULL));
-- Una completa lleva destinatario mientras no se cumpla su plazo; una simplificada, nunca (ni su NIF ni su domicilio).
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_recipient_check" CHECK (
  CASE WHEN "invoiceType" IN ('F2', 'R5') THEN "recipientName" IS NULL AND "recipientTaxIdEnc" IS NULL AND "recipientAddress" IS NULL
       ELSE "recipientName" IS NOT NULL OR "purgedAt" IS NOT NULL END
);
-- Una simplificada y su rectificativa son siempre de una compra. Una factura suma más de 0; una rectificativa es por diferencias (casi siempre en negativo; en
-- positivo si se anula una devolución ya rectificada) y su cuota nunca va con otro signo que su total.
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_simplified_purchase_check" CHECK ("invoiceType" NOT IN ('F2', 'R5') OR "contributionId" IS NOT NULL);
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_amounts_check" CHECK (
  "baseAmountCents" + "taxAmountCents" = "totalAmountCents"
  AND CASE WHEN "invoiceType" IN ('R1', 'R5') THEN "totalAmountCents" <> 0 AND sign("taxAmountCents") IN (0, sign("totalAmountCents")) ELSE "totalAmountCents" > 0 AND "taxAmountCents" >= 0 END
);

-- Rectificativa: mismo tipo de factura que la que corrige (R1 de una F1, R5 de una F2), de la misma entidad y, si es de una compra, de la misma compra.
CREATE FUNCTION "Invoice_rectification_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original RECORD;
BEGIN
  IF NEW."rectifiesInvoiceId" IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT "invoiceType", "organizationId", "contributionId" INTO original FROM "Invoice" WHERE "id" = NEW."rectifiesInvoiceId";
  IF original."invoiceType" IS DISTINCT FROM (CASE NEW."invoiceType" WHEN 'R1' THEN 'F1' WHEN 'R5' THEN 'F2' END)
     OR original."organizationId" <> NEW."organizationId"
     OR original."contributionId" IS DISTINCT FROM NEW."contributionId" THEN
    RAISE EXCEPTION 'Invoice_rectification_guard: la rectificativa % no corresponde a la factura que corrige', NEW."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ SET search_path FROM CURRENT;
CREATE TRIGGER "Invoice_rectification_guard" BEFORE INSERT ON "Invoice" FOR EACH ROW EXECUTE FUNCTION "Invoice_rectification_guard"();

-- Una factura emitida no cambia: solo su envío a Veri*factu (estado, referencia, reserva), su PDF y el borrado de su destinatario al cumplir el plazo.
CREATE FUNCTION "Invoice_immutable_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Invoice_immutable_guard: una factura emitida no se borra (%)', OLD."invoiceNumber" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."invoiceNumber" IS DISTINCT FROM OLD."invoiceNumber" OR NEW."idempotencyKey" IS DISTINCT FROM OLD."idempotencyKey"
     OR NEW."issuerTaxId" IS DISTINCT FROM OLD."issuerTaxId" OR NEW."issuerName" IS DISTINCT FROM OLD."issuerName" OR NEW."issuerAddress" IS DISTINCT FROM OLD."issuerAddress"
     OR NEW."series" IS DISTINCT FROM OLD."series" OR NEW."invoiceType" IS DISTINCT FROM OLD."invoiceType"
     OR NEW."rectifiesInvoiceId" IS DISTINCT FROM OLD."rectifiesInvoiceId" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."sponsorId" IS DISTINCT FROM OLD."sponsorId" OR NEW."payoutId" IS DISTINCT FROM OLD."payoutId"
     OR NEW."contributionId" IS DISTINCT FROM OLD."contributionId" OR NEW."concept" IS DISTINCT FROM OLD."concept"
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
$$ SET search_path FROM CURRENT;
CREATE TRIGGER "Invoice_immutable_guard" BEFORE UPDATE OR DELETE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION "Invoice_immutable_guard"();

-- Líneas de cada factura.
CREATE TYPE "InvoiceLineKind" AS ENUM ('BRACKET_FEE', 'MAINTENANCE_FEE', 'GATEWAY_FEE', 'DIGITAL_FEE', 'PLEDGE_FEE', 'SPONSOR_FEE');
CREATE TABLE "InvoiceLine" (
    "id" SERIAL NOT NULL,
    "invoiceId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" "InvoiceLineKind" NOT NULL,
    "baseAmountCents" INTEGER NOT NULL,
    "taxRateBps" INTEGER NOT NULL DEFAULT 2100,
    "taxAmountCents" INTEGER NOT NULL,
    "totalAmountCents" INTEGER NOT NULL,
    CONSTRAINT "InvoiceLine_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "InvoiceLine_amounts_check" CHECK ("baseAmountCents" + "taxAmountCents" = "totalAmountCents" AND "totalAmountCents" <> 0 AND "position" >= 1)
);
CREATE UNIQUE INDEX "InvoiceLine_invoiceId_position_key" ON "InvoiceLine"("invoiceId", "position");
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Las líneas tampoco cambian una vez escritas.
CREATE FUNCTION "InvoiceLine_immutable_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'InvoiceLine_immutable_guard: las líneas de una factura emitida no cambian' USING ERRCODE = 'check_violation';
END;
$$ SET search_path FROM CURRENT;
CREATE TRIGGER "InvoiceLine_immutable_guard" BEFORE UPDATE OR DELETE ON "InvoiceLine" FOR EACH ROW EXECUTE FUNCTION "InvoiceLine_immutable_guard"();

-- Las facturas anteriores (gestión de comercios, Sprint 3.5 en adelante) tenían un único importe: su línea.
INSERT INTO "InvoiceLine" ("invoiceId", "position", "kind", "baseAmountCents", "taxRateBps", "taxAmountCents", "totalAmountCents")
SELECT "id", 1, CASE WHEN "payoutId" IS NOT NULL AND "sponsorId" IS NULL THEN 'BRACKET_FEE'::"InvoiceLineKind" ELSE 'SPONSOR_FEE'::"InvoiceLineKind" END,
       "baseAmountCents", "taxRateBps", "taxAmountCents", "totalAmountCents"
FROM "Invoice";
