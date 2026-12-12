-- Sprint 5.22b (N130 (1), decisión del promotor del 2026-12-11, opción B): una campaña conseguida por la votación de su redimensionamiento se consigue a la
-- hora de cierre de la votación (`ResizePoll.closesAt`), como una campaña que se cierra en su fecha, y no cuando la tarea diaria la procesa: una votación
-- que termina el 31 de diciembre cuenta en ese año aunque la tarea la cierre el 1 de enero. El relleno de la migración 20270101090400 tomaba el momento en
-- que la tarea la cerró; aquí se corrige lo ya consolidado (solo datos de demostración: no hay cobros reales hasta el 6.1) con la regla de la aplicación,
-- `deadlineConsolidation(poll.closesAt, cierre)`: la hora de cierre de la votación, o el cierre si fue antes.
UPDATE "Initiative" AS i
SET "consolidatedAt" = LEAST(i."consolidatedAt", p."closesAt")
FROM "ResizePoll" AS p
WHERE p."initiativeId" = i."id"
  AND p."status" = 'CLOSED_APPROVED'
  AND i."consolidatedAt" IS NOT NULL
  AND p."closesAt" < i."consolidatedAt";

-- Sus donativos de familias cuentan en el ejercicio de ese instante en la hora de España (las marcas de tiempo se guardan en UTC), como en 20270101090400.
UPDATE "Contribution" AS c
SET "fiscalYear" = EXTRACT(YEAR FROM ((i."consolidatedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid'))::int
FROM "Initiative" AS i
WHERE c."initiativeId" = i."id"
  AND i."consolidatedAt" IS NOT NULL
  AND c."type" = 'DONATION'
  AND c."status" IN ('COMPLETED', 'CHARGEBACK')
  AND EXISTS (SELECT 1 FROM "ResizePoll" AS p WHERE p."initiativeId" = i."id" AND p."status" = 'CLOSED_APPROVED')
  AND c."fiscalYear" IS DISTINCT FROM EXTRACT(YEAR FROM ((i."consolidatedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid'))::int;
