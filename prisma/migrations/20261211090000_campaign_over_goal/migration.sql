-- =============================================================================
-- KORUM · Sprint 5.17b · Campañas que superan la meta: abiertas hasta su fecha (N24)
--
-- 1. Una campaña con presupuesto que llega a su meta sigue recaudando hasta su fecha límite (decisión 68): `goalReachedAt` guarda la primera vez que la
--    alcanzó, para que los avisos salgan una sola vez. La entidad puede cerrarla antes con una firma (`closedEarlyAt`, `closedEarlyById`).
-- 2. Lo que las familias aportan por encima de la meta va a la reserva adicional del proyecto y lleva el coste real de la pasarela de esa parte y la comisión
--    de la campaña (decisión 128): cada donación guarda su parte por encima de la meta y la pasarela de esa parte, y la campaña guarda la suma de las completadas.
-- Las campañas que ya estaban conseguidas antes de este sprint siguen cerradas. Si les entró algo de más, al liquidarlas paga la comisión de su tramo (decisión 128) y
-- ninguna pasarela (no guardaron la de esos cobros): antes del piloto (Sprint 6.2) no hay campañas reales.
-- =============================================================================

ALTER TABLE "Initiative"
  ADD COLUMN "goalReachedAt" TIMESTAMP(3),
  ADD COLUMN "closedEarlyAt" TIMESTAMP(3),
  ADD COLUMN "closedEarlyById" TEXT,
  ADD COLUMN "overGoalCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "overGoalGatewayCents" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Contribution"
  ADD COLUMN "overGoalCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "overGoalGatewayCents" INTEGER NOT NULL DEFAULT 0;

-- Céntimos enteros y nunca negativos; la pasarela de una parte nunca supera esa parte, y la parte por encima de la meta nunca supera la donación.
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_overGoal_check" CHECK ("overGoalCents" >= 0 AND "overGoalGatewayCents" >= 0 AND "overGoalGatewayCents" <= "overGoalCents");
ALTER TABLE "Contribution" ADD CONSTRAINT "Contribution_overGoal_check" CHECK ("overGoalCents" >= 0 AND "overGoalGatewayCents" >= 0 AND "overGoalGatewayCents" <= "overGoalCents" AND "overGoalCents" <= "amountCents");

-- Las campañas que ya habían llegado a su meta la conservan como fecha de referencia de sus avisos (ya enviados): una que un contracargo reabra no los repite.
UPDATE "Initiative" SET "goalReachedAt" = "updatedAt" WHERE "format" = 'BUDGET' AND "status" IN ('GOAL_REACHED', 'CLOSED');
