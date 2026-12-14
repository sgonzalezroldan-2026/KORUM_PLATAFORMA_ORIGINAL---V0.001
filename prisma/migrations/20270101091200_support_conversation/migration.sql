-- Sprint 5.24a · Conversación corta de soporte (SESIÓN D1), denunciar y ocultar una respuesta del centro (`L-121`) y retirada de una imagen en 72 horas (`L-008`).
--
-- La respuesta única (`replyMessage`, `repliedAt`) pasa a una tabla de mensajes: la consulta original sigue en `SupportTicket.message` y aquí van las respuestas de
-- quien contesta (`ANSWERER`) y lo que la familia escribe después (`SENDER`). Lo ya contestado se copia como el primer mensaje de la conversación.

ALTER TYPE "SupportTopic" ADD VALUE 'IMAGE_REMOVAL';
ALTER TYPE "OpsAlertType" ADD VALUE 'IMAGE_REMOVAL_OVERDUE';

CREATE TYPE "SupportMessageAuthor" AS ENUM ('SENDER', 'ANSWERER');
CREATE TYPE "SupportReportReason" AS ENUM ('OFFENSIVE', 'PERSONAL_DATA', 'SUSPICIOUS_LINK', 'OTHER');

CREATE TABLE "SupportMessage" (
  "id" SERIAL NOT NULL,
  "ticketId" INTEGER NOT NULL,
  "author" "SupportMessageAuthor" NOT NULL,
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reportedAt" TIMESTAMP(3),
  "reportReason" "SupportReportReason",
  "reportResolvedAt" TIMESTAMP(3),
  "hiddenAt" TIMESTAMP(3),
  CONSTRAINT "SupportMessage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SupportMessage_report_complete" CHECK (("reportedAt" IS NULL) = ("reportReason" IS NULL)),
  -- Solo se denuncia y se oculta una respuesta, nunca lo que escribió la familia; y solo se decide sobre una denuncia que existe.
  CONSTRAINT "SupportMessage_moderates_answers_only" CHECK ("author" = 'ANSWERER' OR ("reportedAt" IS NULL AND "hiddenAt" IS NULL)),
  CONSTRAINT "SupportMessage_resolution_needs_report" CHECK ("reportResolvedAt" IS NULL OR "reportedAt" IS NOT NULL)
);

CREATE INDEX "SupportMessage_ticketId_id_idx" ON "SupportMessage"("ticketId", "id");
CREATE INDEX "SupportMessage_reportedAt_reportResolvedAt_idx" ON "SupportMessage"("reportedAt", "reportResolvedAt");

ALTER TABLE "SupportMessage" ADD CONSTRAINT "SupportMessage_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "SupportMessage" ("ticketId", "author", "body", "createdAt")
SELECT "id", 'ANSWERER', "replyMessage", COALESCE("repliedAt", "updatedAt") FROM "SupportTicket" WHERE "replyMessage" IS NOT NULL AND "replyMessage" <> '';

ALTER TABLE "SupportTicket" DROP COLUMN "replyMessage";
ALTER TABLE "SupportTicket" DROP COLUMN "repliedAt";

-- Cuándo la reabrió la familia por última vez: las 72 horas de una petición de retirar una imagen cuentan desde ahí.
ALTER TABLE "SupportTicket" ADD COLUMN "reopenedAt" TIMESTAMP(3);

-- Ficheros públicos retirados (L-102): cuándo se confirmó que ya no están en el almacén.
ALTER TABLE "FileAsset" ADD COLUMN "storageRemovedAt" TIMESTAMP(3);
CREATE INDEX "FileAsset_retired_public_idx" ON "FileAsset" ("deletedAt") WHERE "visibility" = 'PUBLIC' AND "storageRemovedAt" IS NULL;
