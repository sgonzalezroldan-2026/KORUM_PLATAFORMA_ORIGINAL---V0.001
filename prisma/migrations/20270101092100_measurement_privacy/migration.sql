-- Sprint 5.26 (auditoría de seguridad): la pregunta «¿Qué te ha animado a aportar?» no puede cruzarse con un pago (decisión 264).
--  · Contribution.motiveAnsweredAt (la hora exacta) pasa a motiveAsked (sí o no).
--  · MotiveCounter deja de guardar iniciativa, entidad y día: un total por mes y respuesta de toda la plataforma.

ALTER TABLE "Contribution" ADD COLUMN "motiveAsked" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Contribution" SET "motiveAsked" = true WHERE "motiveAnsweredAt" IS NOT NULL;
ALTER TABLE "Contribution" DROP COLUMN "motiveAnsweredAt";

DROP TABLE "MotiveCounter";

CREATE TABLE "MotiveCounter" (
    "id" SERIAL NOT NULL,
    "month" DATE NOT NULL,
    "motive" "SupportMotive" NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "MotiveCounter_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MotiveCounter_month_motive_key" ON "MotiveCounter"("month", "motive");
ALTER TABLE "MotiveCounter" ADD CONSTRAINT "MotiveCounter_count_check" CHECK ("count" >= 0);
