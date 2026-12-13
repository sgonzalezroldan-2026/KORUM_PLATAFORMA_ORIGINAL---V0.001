-- Sprint 5.11b (P18 (4)): subida directa al almacén. Una función de Vercel no admite más de 4,5 MB de cuerpo, así que las fotos de un logro (hasta 8 MB) y el
-- justificante de una liquidación (hasta 10 MB) los sube el navegador a una zona de espera del cubo privado con una URL firmada. Cada permiso es una fila:
-- de qué entidad, para qué uso, quién lo pidió, el tipo y el tamaño que declaró, hasta cuándo vale y cuándo se usó. Al confirmar, el servidor reclama la fila
-- (solo la misma persona, la misma entidad y el mismo uso, una vez y sin caducar), lee el fichero, lo comprueba entero y lo guarda en su sitio. La purga
-- semanal borra las filas caducadas hace más de un día y lo que quede de ellas en el almacén.

CREATE TABLE "PendingUpload" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "purpose" "FilePurpose" NOT NULL,
    "uploadedById" TEXT,
    "objectKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "extension" TEXT,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),

    CONSTRAINT "PendingUpload_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PendingUpload_purpose_check" CHECK ("purpose" IN ('INITIATIVE_BEFORE', 'INITIATIVE_AFTER', 'PROVIDER_INVOICE')),
    CONSTRAINT "PendingUpload_size_check" CHECK ("sizeBytes" > 0),
    CONSTRAINT "PendingUpload_key_check" CHECK ("objectKey" LIKE 'staging/%'),
    CONSTRAINT "PendingUpload_expiry_check" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "PendingUpload_objectKey_key" ON "PendingUpload"("objectKey");
CREATE INDEX "PendingUpload_uploadedById_createdAt_idx" ON "PendingUpload"("uploadedById", "createdAt");
CREATE INDEX "PendingUpload_expiresAt_idx" ON "PendingUpload"("expiresAt");

ALTER TABLE "PendingUpload" ADD CONSTRAINT "PendingUpload_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PendingUpload" ADD CONSTRAINT "PendingUpload_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
