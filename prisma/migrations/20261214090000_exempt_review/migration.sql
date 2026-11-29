-- =============================================================================
-- KORUM · Sprint 5.18a3 · Revisión de las campañas de categoría exenta por el Super-Admin (N30)
--
-- 1. Una campaña con presupuesto de una categoría al 0 % ya no se publica al momento (decisión 138): al publicarla queda en revisión, sin cobrar y fuera del
--    portal, hasta 5 días. `ExemptCampaignReview` guarda cada envío con lo que se envió (título, descripción, categoría y destino declarado), su huella, su
--    plazo, el compromiso de quien firma y la decisión: aprobada (con sello), publicada sola a los 5 días (sin sello), rechazada con un motivo cerrado y su
--    explicación, o retirada por la entidad para seguir editándola. Solo puede haber una revisión pendiente por campaña.
-- 2. El destino declarado (decisión 140) vive en la propia campaña mientras es borrador (`exemptPurposeType`, `exemptPayeeName`, `exemptActivityOn` y el
--    justificante opcional `exemptEvidenceFileId`) y ya no cambia al publicarse. `exemptReviewDeadlineAt` marca la revisión en curso (el Estudio no edita ni
--    publica mientras tiene valor) y `exemptApprovedAt`, la aprobación expresa con la que se publicó, que da el sello en la ficha, el cartel y la tarjeta.
-- Las campañas al 0 % que ya recaudaban antes de este sprint no se tocan: la consola las lista como «sin revisión previa». Antes del piloto (6.2) no hay
-- entidades reales.
-- =============================================================================

CREATE TYPE "ExemptReviewStatus" AS ENUM ('PENDING', 'APPROVED', 'AUTO_APPROVED', 'REJECTED', 'WITHDRAWN');
CREATE TYPE "ExemptRejectReason" AS ENUM ('NOT_IN_CATEGORY', 'UNCLEAR_PURPOSE', 'AMOUNT_MISMATCH', 'IDENTIFIES_PERSON', 'CONTENT_NOT_ALLOWED', 'OTHER');
CREATE TYPE "ExemptPurposeType" AS ENUM ('TRIP_OR_CAMP', 'STUDY_TRIP', 'COMMUNITY_EVENT', 'SCHOLARSHIP', 'NGO_DONATION', 'OTHER_SOCIAL');

ALTER TYPE "FilePurpose" ADD VALUE 'EXEMPT_EVIDENCE';

ALTER TABLE "Initiative"
  ADD COLUMN "exemptPurposeType" "ExemptPurposeType",
  ADD COLUMN "exemptPayeeName" TEXT,
  ADD COLUMN "exemptActivityOn" TEXT,
  ADD COLUMN "exemptEvidenceFileId" TEXT,
  ADD COLUMN "exemptReviewDeadlineAt" TIMESTAMP(3),
  ADD COLUMN "exemptApprovedAt" TIMESTAMP(3);

-- La fecha de la actividad es un día del calendario; quien recibe el dinero, un texto corto. Una campaña en revisión sigue siendo un borrador sin cobrar,
-- y el sello solo lo lleva una campaña que se publicó.
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_exempt_purpose_check"
  CHECK (("exemptActivityOn" IS NULL OR "exemptActivityOn" ~ '^\d{4}-\d{2}-\d{2}$')
     AND ("exemptPayeeName" IS NULL OR char_length("exemptPayeeName") <= 120)
     AND ("exemptReviewDeadlineAt" IS NULL OR ("status" = 'BUDGETING' AND "raisedCents" = 0))
     AND ("exemptApprovedAt" IS NULL OR "status" <> 'BUDGETING'));

CREATE INDEX "Initiative_exemptReviewDeadlineAt_idx" ON "Initiative"("exemptReviewDeadlineAt");

ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_exemptEvidenceFileId_fkey" FOREIGN KEY ("exemptEvidenceFileId") REFERENCES "FileAsset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "ExemptCampaignReview" (
  "id" SERIAL NOT NULL,
  "initiativeId" INTEGER NOT NULL,
  "organizationId" TEXT NOT NULL,
  "status" "ExemptReviewStatus" NOT NULL DEFAULT 'PENDING',
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "submittedById" TEXT NOT NULL,
  "deadlineAt" TIMESTAMP(3) NOT NULL,
  "commitmentAcceptedAt" TIMESTAMP(3) NOT NULL,
  "commitmentVersion" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "rewardText" TEXT,
  "category" TEXT NOT NULL,
  "goalCents" INTEGER NOT NULL,
  "purposeType" "ExemptPurposeType" NOT NULL,
  "payeeName" TEXT NOT NULL,
  "activityOn" TEXT,
  "evidenceFileId" TEXT,
  "decidedAt" TIMESTAMP(3),
  "decidedById" TEXT,
  "rejectReason" "ExemptRejectReason",
  "decisionNote" TEXT,
  "publishedAt" TIMESTAMP(3),
  "publishFailure" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "ExemptCampaignReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ExemptCampaignReview_dates_check" CHECK ("deadlineAt" > "submittedAt" AND "commitmentAcceptedAt" <= "deadlineAt"),
  CONSTRAINT "ExemptCampaignReview_goal_check" CHECK ("goalCents" > 0),
  CONSTRAINT "ExemptCampaignReview_texts_check" CHECK (char_length("payeeName") BETWEEN 2 AND 120 AND ("activityOn" IS NULL OR "activityOn" ~ '^\d{4}-\d{2}-\d{2}$') AND ("decisionNote" IS NULL OR char_length("decisionNote") <= 1000)),
  -- Pendiente: sin decisión. Decidida: con su fecha; el Super-Admin firma las suyas (la publicación sola y la retirada no tienen a nadie del Super-Admin).
  CONSTRAINT "ExemptCampaignReview_decision_check" CHECK (
    ("status" = 'PENDING' AND "decidedAt" IS NULL AND "decidedById" IS NULL AND "rejectReason" IS NULL AND "publishedAt" IS NULL)
    OR ("status" = 'APPROVED' AND "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL AND "rejectReason" IS NULL)
    OR ("status" = 'AUTO_APPROVED' AND "decidedAt" IS NOT NULL AND "decidedById" IS NULL AND "rejectReason" IS NULL)
    OR ("status" = 'REJECTED' AND "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL AND "rejectReason" IS NOT NULL AND "decisionNote" IS NOT NULL AND char_length("decisionNote") >= 10 AND "publishedAt" IS NULL)
    OR ("status" = 'WITHDRAWN' AND "decidedAt" IS NOT NULL AND "rejectReason" IS NULL AND "publishedAt" IS NULL)
  ),
  CONSTRAINT "ExemptCampaignReview_published_check" CHECK ("publishedAt" IS NULL OR "publishFailure" IS NULL)
);

-- Una sola revisión pendiente por campaña: dos publicaciones a la vez no abren dos.
CREATE UNIQUE INDEX "ExemptCampaignReview_one_pending_idx" ON "ExemptCampaignReview"("initiativeId") WHERE "status" = 'PENDING';
CREATE INDEX "ExemptCampaignReview_status_deadlineAt_idx" ON "ExemptCampaignReview"("status", "deadlineAt");
CREATE INDEX "ExemptCampaignReview_initiativeId_id_idx" ON "ExemptCampaignReview"("initiativeId", "id");
CREATE INDEX "ExemptCampaignReview_organizationId_idx" ON "ExemptCampaignReview"("organizationId");

ALTER TABLE "ExemptCampaignReview" ADD CONSTRAINT "ExemptCampaignReview_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExemptCampaignReview" ADD CONSTRAINT "ExemptCampaignReview_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
