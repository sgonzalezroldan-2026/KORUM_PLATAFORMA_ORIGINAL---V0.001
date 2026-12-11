-- Sprint 5.22a (decisión 28): una campaña con presupuesto se consigue al cerrarse con la meta (en su fecha, antes por la entidad o con el Auto-Impulso) o al
-- cerrarse la votación de su redimensionamiento. Desde ese instante sus donativos tienen certificado fiscal y cuentan en el ejercicio de ese instante, en la
-- hora de España.
ALTER TABLE "Initiative" ADD COLUMN "consolidatedAt" TIMESTAMP(3);

-- Lo ya conseguido antes de esta migración (solo datos de demostración: no hay cobros reales hasta el 6.1), con la misma regla que la aplicación: cerrada
-- antes por la entidad, en ese momento; tras una votación aprobada, al cerrarse la votación (el último paso a GOAL_REACHED que dejó su rastro,
-- `initiative.status_changed`); en su fecha, su fecha de cierre, aunque la tarea la procesara después.
WITH reached AS (
  SELECT i."id",
    (
      SELECT MAX(a."occurredAt")
      FROM "AuditLog" AS a
      WHERE a."action" = 'initiative.status_changed'
        AND a."targetType" = 'Initiative'
        AND a."targetId" = i."id"::text
        AND a."metadataJson" ->> 'to' = 'GOAL_REACHED'
    ) AS "reachedAt",
    i."closedEarlyAt",
    i."closesAt",
    EXISTS (SELECT 1 FROM "ResizePoll" AS p WHERE p."initiativeId" = i."id" AND p."status" = 'CLOSED_APPROVED') AS "voted"
  FROM "Initiative" AS i
  WHERE i."format" = 'BUDGET' AND i."status" IN ('GOAL_REACHED', 'CLOSED')
)
UPDATE "Initiative" AS i
SET "consolidatedAt" = CASE
  WHEN r."closedEarlyAt" IS NOT NULL THEN r."closedEarlyAt"
  WHEN r."voted" THEN COALESCE(r."reachedAt", r."closesAt")
  ELSE LEAST(COALESCE(r."reachedAt", r."closesAt"), r."closesAt")
END
FROM reached AS r
WHERE i."id" = r."id";

-- Sus donativos de familias cuentan en el ejercicio de ese instante en la hora de España (las marcas de tiempo se guardan en UTC).
UPDATE "Contribution" AS c
SET "fiscalYear" = EXTRACT(YEAR FROM ((i."consolidatedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid'))::int
FROM "Initiative" AS i
WHERE c."initiativeId" = i."id"
  AND i."consolidatedAt" IS NOT NULL
  AND c."type" = 'DONATION'
  AND c."status" IN ('COMPLETED', 'CHARGEBACK');
