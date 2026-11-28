-- =============================================================================
-- KORUM · Sprint 5.17 · Campañas vencidas: devolución automática a los 14 días (N7)
--
-- 1. Una campaña vencida sin llegar a la meta guarda cuándo empieza su devolución automática (decisión 29): el comienzo, en España, del día siguiente al
--    último para decidir. Son 14 días naturales desde el vencimiento o, si antes deja de dar tiempo a votar un proyecto más pequeño, el día en que ya no da
--    (la votación necesita 18 de los 90 días de PAYCOMET desde el primer cobro, así que ese día es el 72 desde el primer cobro). Sin votación posible, es el
--    propio vencimiento (decisión 125). Una suspensión no lo para (decisión 126).
-- 2. Las campañas que ya estaban vencidas y sin decidir reciben la suya, con 8 días desde hoy como mínimo si aún da tiempo a votar (así les llegan los avisos de
--    7, 3 y 1 días), y quienes donaron reciben su fecha. Los recordatorios antiguos sin enviar se cancelan.
-- =============================================================================

ALTER TABLE "Initiative" ADD COLUMN "expiredRefundAt" TIMESTAMP(3);

-- Sin CHECK de estado: una campaña rehecha por votación (que venció y tiene su fecha) puede volver a recaudar si una devolución forzosa la deja por debajo de
-- su meta. La fecha solo se lee mientras la campaña está vencida (`EXPIRED`).

CREATE INDEX "Initiative_status_expiredRefundAt_idx" ON "Initiative"("status", "expiredRefundAt");

-- Las fechas se guardan en UTC sin zona; los días se cuentan en la hora de España. Lo que llegue antes entre los 14 días (con un mínimo de 8 desde hoy, para que
-- lleguen los avisos de 7, 3 y 1) y el día en que deja de dar tiempo a votar; si ese día ya pasó, la tarea la devuelve en su primera ejecución (decisión 125).
UPDATE "Initiative" SET "expiredRefundAt" = LEAST(
  GREATEST(
    ((date_trunc('day', ("closesAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid') + INTERVAL '15 days') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC',
    ((date_trunc('day', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')) + INTERVAL '8 days') AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC'
  ),
  COALESCE(((date_trunc('day', (("firstPayinAt" + INTERVAL '72 days') AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid')) AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC', 'infinity'::timestamp)
)
WHERE "status" = 'EXPIRED';

-- A quienes donaron en esas campañas también les llega su fecha (decisión 127): la difusión sale con la primera ejecución de la tarea.
INSERT INTO "SupporterBroadcast" ("initiativeId", "templateKey", "createdAt")
SELECT "id", 'initiative.expiredSupporter', CURRENT_TIMESTAMP FROM "Initiative" WHERE "status" = 'EXPIRED'
ON CONFLICT ("initiativeId", "templateKey") DO NOTHING;

-- Los recordatorios del Sprint 5.5b que aún no habían salido (por la ventana de 90 días, sin fecha de devolución) ya no son verdad: se cancelan.
UPDATE "OutboxMessage" SET "status" = 'CANCELLED'
WHERE "templateKey" = 'expired.decisionReminder' AND "status" IN ('PENDING', 'FAILED') AND NOT ("payloadJson" ? 'refundAt');
