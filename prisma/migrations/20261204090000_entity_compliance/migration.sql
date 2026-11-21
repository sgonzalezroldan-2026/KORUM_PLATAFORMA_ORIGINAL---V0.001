-- =============================================================================
-- KORUM · Sprint 5.10c · Cumplimiento: la entidad, el buzón de ideas y la consola
--
-- 1. Documento de identidad de quien representa (decisión 92, `L-042`): de quién es (quien lo sube, la otra persona firmante o una persona que no firma en KORUM) y,
--    si es de la otra persona firmante, su cuenta. Como el resto del documento, no se edita después de subirlo.
-- 2. Compromiso de confidencialidad de la consola del Super-Admin (decisión 94, `L-059`): versión aceptada y cuándo.
-- 3. Firmas del buzón dadas por buenas (decisión 93, `L-007`): el motivo, de una lista cerrada y sin texto libre.
-- 4. Email directo de KORUM a una entidad (`L-054`): el texto se conserva 12 meses en su propia tabla (la bandeja de salida lo borra al enviarlo).
-- =============================================================================

-- 1. Documento de identidad de quien representa ------------------------------------------------------------------------------------------------
CREATE TYPE "KybDocumentHolder" AS ENUM ('SELF', 'OTHER_SIGNER', 'THIRD_PARTY');

ALTER TABLE "KybDocument" ADD COLUMN "holder" "KybDocumentHolder",
ADD COLUMN "holderUserId" TEXT;

-- Solo el documento de identidad dice de quién es, y solo el de la otra persona firmante guarda su cuenta. Los subidos antes de este sprint quedan sin decirlo.
ALTER TABLE "KybDocument" ADD CONSTRAINT "KybDocument_holder_check" CHECK (
  ("kind" = 'REPRESENTATIVE_ID' OR ("holder" IS NULL AND "holderUserId" IS NULL))
  AND ("holderUserId" IS NULL OR "holder" = 'OTHER_SIGNER')
  AND ("holder" IS DISTINCT FROM 'OTHER_SIGNER' OR "holderUserId" IS NOT NULL)
);

-- La guarda de siempre, con las dos columnas nuevas: un documento entregado no se edita ni se borra; lo único que cambia, una vez, es que deja de ser el vigente.
CREATE OR REPLACE FUNCTION "kyb_document_append_only"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un documento KYB no se borra (KybDocument %).', OLD."id";
  END IF;
  IF OLD."replacedAt" IS NOT NULL OR NEW."replacedAt" IS NULL
     OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."fileId" IS DISTINCT FROM OLD."fileId" OR NEW."uploadedById" IS DISTINCT FROM OLD."uploadedById"
     OR NEW."holder" IS DISTINCT FROM OLD."holder" OR NEW."holderUserId" IS DISTINCT FROM OLD."holderUserId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'Un documento KYB solo puede marcarse como sustituido, una vez (KybDocument %).', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path FROM CURRENT;

-- 2. Compromiso de confidencialidad de la consola ----------------------------------------------------------------------------------------------
ALTER TABLE "User" ADD COLUMN "consoleConfidentialityAcceptedAt" TIMESTAMP(3),
ADD COLUMN "consoleConfidentialityVersion" TEXT;

ALTER TABLE "User" ADD CONSTRAINT "User_console_confidentiality_check" CHECK (("consoleConfidentialityVersion" IS NULL) = ("consoleConfidentialityAcceptedAt" IS NULL));

-- 3. Motivo al dar por buena una firma del buzón -----------------------------------------------------------------------------------------------
ALTER TABLE "IdeaSignatureAudit" ADD COLUMN "revalidationReason" TEXT;

ALTER TABLE "IdeaSignatureAudit" ADD CONSTRAINT "IdeaSignatureAudit_revalidation_reason_check" CHECK (
  "revalidationReason" IS NULL
  OR ("status" = 'VERIFIED' AND "revalidationReason" IN ('SHARED_FAMILY_DEVICE', 'SHARED_NETWORK', 'PERSON_CONFIRMED', 'OTHER_VERIFIED'))
);

-- 4. Email directo de KORUM, conservado 12 meses -----------------------------------------------------------------------------------------------
CREATE TABLE "PlatformDirectMessage" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "recipients" INTEGER NOT NULL,
    "sentById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformDirectMessage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PlatformDirectMessage_recipients_check" CHECK ("recipients" > 0)
);

CREATE INDEX "PlatformDirectMessage_organizationId_createdAt_idx" ON "PlatformDirectMessage"("organizationId", "createdAt");
CREATE INDEX "PlatformDirectMessage_createdAt_idx" ON "PlatformDirectMessage"("createdAt");

ALTER TABLE "PlatformDirectMessage" ADD CONSTRAINT "PlatformDirectMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
