-- =============================================================================
-- KORUM · Sprint 5.18a · Medallas que suben solas (P23)
--
-- 1. Una campaña con presupuesto cuenta para la medalla de su entidad al terminar de liquidarse (decisión 132): `medalCountedAt` hace el recuento
--    idempotente y `medalCountedPeriod` guarda el curso en que contó, que es el que enseña el informe de la medalla. Una vez contada no se descuenta
--    (decisión 133).
-- 2. Al subir de nivel, la entidad recibe al momento la diferencia de beca entre el nivel nuevo y el anterior (decisión 134); `medalRankReachedAt` guarda
--    cuándo, para que el panel lo celebre. El nivel nunca baja. `medalGrantCourseCents` guarda la beca concedida en el curso: la subida da solo lo que falta
--    para la beca del nivel nuevo, aunque la consola haya cambiado las becas a mitad de curso. Se rellena con la beca vigente del nivel de cada entidad.
-- Las campañas ya liquidadas antes de este sprint quedan marcadas como contadas en su curso: los contadores de la semilla ya las incluyen y no deben volver a
-- sumar. Antes del piloto (Sprint 6.2) no hay entidades reales.
-- =============================================================================

ALTER TABLE "Initiative"
  ADD COLUMN "medalCountedAt" TIMESTAMP(3),
  ADD COLUMN "medalCountedPeriod" TEXT;

ALTER TABLE "Organization"
  ADD COLUMN "medalRankReachedAt" TIMESTAMP(3),
  ADD COLUMN "medalGrantCourseCents" INTEGER NOT NULL DEFAULT 0;

-- Contadores y nivel nunca negativos; el histórico nunca es menor que lo del curso.
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_medal_counters_check"
  CHECK ("completedThisYear" >= 0 AND "completedHistorical" >= "completedThisYear" AND "medalRank" >= 0 AND "medalGrantAvailableCents" >= 0 AND "medalGrantCourseCents" >= 0);

-- Una campaña contada lleva siempre su fecha; el curso puede faltar solo si su entidad aún no tenía curso asignado.
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_medal_counted_check" CHECK ("medalCountedPeriod" IS NULL OR "medalCountedAt" IS NOT NULL);

UPDATE "Initiative"
   SET "medalCountedAt" = COALESCE("closedAt", "updatedAt"), "medalCountedPeriod" = "academicYear"
 WHERE "format" = 'BUDGET' AND "status" = 'CLOSED';

UPDATE "Organization" o
   SET "medalGrantCourseCents" = t."grantCents"
  FROM "MedalTierConfig" t
 WHERE t."rank" = o."medalRank" AND o."medalRank" > 0;
