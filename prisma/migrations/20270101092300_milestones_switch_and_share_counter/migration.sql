-- Sprint 5.27b (decisión 269): hitos de la comunidad y sellos del curso.
--  · Organization.milestonesEnabled: interruptor de toda la entidad. Encendido por defecto: los hitos se calculan con lo que ya existe y no se guardan.
--  · MilestoneShareCounter: cuántas veces se pulsó «Compartir este logro», un total por día (en España) y entidad. No guarda IP, email, identificador de navegador
--    ni de persona, ni cuál fue el hito.
ALTER TABLE "Organization" ADD COLUMN "milestonesEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "MilestoneShareCounter" (
    "id" SERIAL NOT NULL,
    "day" DATE NOT NULL,
    "organizationId" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "MilestoneShareCounter_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MilestoneShareCounter_day_organizationId_key" ON "MilestoneShareCounter"("day", "organizationId");
CREATE INDEX "MilestoneShareCounter_organizationId_day_idx" ON "MilestoneShareCounter"("organizationId", "day");

ALTER TABLE "MilestoneShareCounter" ADD CONSTRAINT "MilestoneShareCounter_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Un contador nunca es negativo.
ALTER TABLE "MilestoneShareCounter" ADD CONSTRAINT "MilestoneShareCounter_count_check" CHECK ("count" >= 0);
