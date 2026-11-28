-- =============================================================================
-- KORUM · Sprint 5.16c · Comercios en dos modos: plazos, renovación y avisos (N4)
--
-- 1. Moderación en publicidad a 14 días (decisión 78, que cambia la 24): si la entidad no decide, el comercio queda admitido. El plazo se guarda porque una
--    suspensión lo para y al levantarse se alarga (decisión 119). `admittedAt` dice cuándo quedó admitido, sea como sea.
-- 2. Factura de la entidad al comercio (decisión 120), subida en PDF tras admitirlo, con recordatorios.
-- 3. Baja de los emails de renovación (LSSI art. 21.2, decisión 122).
-- 4. Renovación pagada dos veces (decisión 25): su dinero espera 14 días sin repartirse para poder devolverlo entero.
-- 5. Purgas del contacto y de los datos de facturación (tabla de plazos §3.8, `L-039`).
-- =============================================================================

ALTER TYPE "FilePurpose" ADD VALUE 'SPONSOR_ENTITY_INVOICE';

ALTER TABLE "Sponsor" ADD COLUMN "decisionDeadlineAt" TIMESTAMP(3);
ALTER TABLE "Sponsor" ADD COLUMN "admittedAt" TIMESTAMP(3);
ALTER TABLE "Sponsor" ADD COLUMN "admittedTacitly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Sponsor" ADD COLUMN "entityInvoiceFileId" TEXT;
ALTER TABLE "Sponsor" ADD COLUMN "entityInvoiceAt" TIMESTAMP(3);
ALTER TABLE "Sponsor" ADD COLUMN "renewalOptOutAt" TIMESTAMP(3);
ALTER TABLE "Sponsor" ADD COLUMN "duplicateHeldUntil" TIMESTAMP(3);
ALTER TABLE "Sponsor" ADD COLUMN "contactPurgedAt" TIMESTAMP(3);
ALTER TABLE "Sponsor" ADD COLUMN "billingPurgedAt" TIMESTAMP(3);

-- La factura de la entidad no se borra con su comercio: se conserva con su plazo (6 años desde el cierre del ejercicio del cobro).
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_entityInvoiceFileId_fkey" FOREIGN KEY ("entityInvoiceFileId") REFERENCES "FileAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Solo un comercio admitido sin decisión tiene fecha de admisión; solo en publicidad (con IVA de la entidad) hay factura de la entidad; y solo una
-- renovación que espera en su bolsa puede estar retenida por un pago doble.
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_admitted_tacitly_check" CHECK (NOT "admittedTacitly" OR "admittedAt" IS NOT NULL);
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_entity_invoice_check" CHECK ("entityInvoiceFileId" IS NULL OR ("entityVatCents" > 0 AND "entityInvoiceAt" IS NOT NULL));
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_duplicate_hold_check" CHECK ("duplicateHeldUntil" IS NULL OR ("renewedFromId" IS NOT NULL AND "status" = 'CREDIT_POOL'));

CREATE INDEX "Sponsor_status_decisionDeadlineAt_idx" ON "Sponsor"("status", "decisionDeadlineAt");

-- Los comercios en publicidad ya cobrados y sin decidir tienen 14 días desde su cobro (una renovación nunca se modera), y al menos 7 desde hoy: nadie queda admitido
-- al desplegar sin sus avisos (auditoría financiera del 5.16c, H3). Los ya admitidos, desde su cobro: no se sabe cuándo se admitieron y así no reciben
-- recordatorios de factura de hace meses.
UPDATE "Sponsor" SET "decisionDeadlineAt" = GREATEST("paidAt" + INTERVAL '14 days', CURRENT_TIMESTAMP + INTERVAL '7 days')
WHERE "status" = 'PENDING' AND "mode" = 'ADVERTISING' AND "paidAt" IS NOT NULL AND "renewedFromId" IS NULL;
UPDATE "Sponsor" SET "admittedAt" = "paidAt" WHERE "status" IN ('APPROVED', 'CREDIT_POOL') AND "paidAt" IS NOT NULL;

-- 6. Una renovación devuelta (la pagada dos veces que el comercio recupera, o un contracargo) ya no cuenta como la renovación pagada de su año: ese año se puede
--    volver a renovar. La regla «un año, una renovación pagada» sigue valiendo para las que no se han devuelto.
DROP INDEX "Sponsor_one_paid_renewal_key";
CREATE UNIQUE INDEX "Sponsor_one_paid_renewal_key" ON "Sponsor"("renewedFromId") WHERE "paidAt" IS NOT NULL AND "status" <> 'REFUNDED';
