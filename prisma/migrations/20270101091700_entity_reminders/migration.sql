-- Sprint 5.25d (R-26, R-31): recordatorios automáticos a la entidad (como mucho uno por semana), la baja de cada persona y el resumen diario al Super-Admin. No mueve dinero.

ALTER TYPE "JobType" ADD VALUE 'ENTITY_REMINDERS';
ALTER TYPE "JobType" ADD VALUE 'ADMIN_DAILY_SUMMARY';

CREATE TYPE "EntityReminderKind" AS ENUM ('CAMPAIGN_CLOSING', 'CAMPAIGN_MIDPOINT', 'NO_CAMPAIGN_FIRST', 'NO_CAMPAIGN_SECOND', 'COURSE_START');

-- Cada recordatorio enviado: la clave impide repetirlo y la fecha da el tope de uno por semana y entidad.
CREATE TABLE "EntityReminder" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "EntityReminderKind" NOT NULL,
    "initiativeId" INTEGER,
    "dedupeKey" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EntityReminder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EntityReminder_dedupeKey_key" ON "EntityReminder"("dedupeKey");
CREATE INDEX "EntityReminder_organizationId_sentAt_idx" ON "EntityReminder"("organizationId", "sentAt");

ALTER TABLE "EntityReminder" ADD CONSTRAINT "EntityReminder_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Baja de los recordatorios, de cada persona (LSSI art. 21.2): los avisos del servicio siguen llegando.
ALTER TABLE "User" ADD COLUMN "entityRemindersOffAt" TIMESTAMP(3);
