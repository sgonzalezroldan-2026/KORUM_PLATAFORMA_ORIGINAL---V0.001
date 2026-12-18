-- Sprint 5.26 (P19, R-28, R-36; decisiones 263 a 265 del promotor): medición del negocio sin cookies y sin datos de nadie.
--  · FunnelCounter: totales por día (en España) e iniciativa de las visitas a la ficha, aperturas del pago, pulsaciones de «Pagar» y de compartir.
--  · MotiveCounter: totales de la pregunta de después de pagar (qué animó a aportar). Contribution.motiveAnsweredAt solo dice que ese pago ya contestó, nunca qué.
--  · CampaignFeedback: cómo ha ido la campaña según la entidad, una respuesta cerrada por campaña terminada.
-- Ninguna de las tres tablas guarda IP, email, identificador de navegador ni de persona.

CREATE TYPE "FunnelEvent" AS ENUM ('INITIATIVE_VIEW', 'CHECKOUT_OPEN', 'PAY_CLICK', 'SHARE_CLICK');
CREATE TYPE "SupportMotive" AS ENUM ('INITIATIVE', 'CLOSE_TO_ME', 'ASKED', 'COURSE_CHALLENGE', 'SUPPORT_ENTITY');
CREATE TYPE "CampaignRating" AS ENUM ('VERY_GOOD', 'GOOD', 'OK', 'BAD');

ALTER TABLE "Contribution" ADD COLUMN "motiveAnsweredAt" TIMESTAMP(3);

CREATE TABLE "FunnelCounter" (
    "id" SERIAL NOT NULL,
    "day" DATE NOT NULL,
    "initiativeId" INTEGER NOT NULL,
    "organizationId" TEXT NOT NULL,
    "event" "FunnelEvent" NOT NULL,
    "bucket" INTEGER NOT NULL DEFAULT 0,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "FunnelCounter_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MotiveCounter" (
    "id" SERIAL NOT NULL,
    "day" DATE NOT NULL,
    "initiativeId" INTEGER NOT NULL,
    "organizationId" TEXT NOT NULL,
    "motive" "SupportMotive" NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "MotiveCounter_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CampaignFeedback" (
    "id" SERIAL NOT NULL,
    "initiativeId" INTEGER NOT NULL,
    "organizationId" TEXT NOT NULL,
    "rating" "CampaignRating",
    "answeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignFeedback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FunnelCounter_day_initiativeId_event_bucket_key" ON "FunnelCounter"("day", "initiativeId", "event", "bucket");
CREATE INDEX "FunnelCounter_organizationId_day_idx" ON "FunnelCounter"("organizationId", "day");
CREATE UNIQUE INDEX "MotiveCounter_day_initiativeId_motive_key" ON "MotiveCounter"("day", "initiativeId", "motive");
CREATE INDEX "MotiveCounter_organizationId_day_idx" ON "MotiveCounter"("organizationId", "day");
CREATE UNIQUE INDEX "CampaignFeedback_initiativeId_key" ON "CampaignFeedback"("initiativeId");
CREATE INDEX "CampaignFeedback_organizationId_answeredAt_idx" ON "CampaignFeedback"("organizationId", "answeredAt");

ALTER TABLE "FunnelCounter" ADD CONSTRAINT "FunnelCounter_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MotiveCounter" ADD CONSTRAINT "MotiveCounter_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignFeedback" ADD CONSTRAINT "CampaignFeedback_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Un contador nunca es negativo, y el tramo de tiempo (de 1 a 6) solo existe en las pulsaciones de «Pagar»; en el resto vale 0.
ALTER TABLE "FunnelCounter" ADD CONSTRAINT "FunnelCounter_count_check" CHECK ("count" >= 0);
ALTER TABLE "FunnelCounter" ADD CONSTRAINT "FunnelCounter_bucket_check"
  CHECK (("event"::text = 'PAY_CLICK' AND "bucket" BETWEEN 1 AND 6) OR ("event"::text <> 'PAY_CLICK' AND "bucket" = 0));
ALTER TABLE "MotiveCounter" ADD CONSTRAINT "MotiveCounter_count_check" CHECK ("count" >= 0);
