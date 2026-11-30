-- =============================================================================
-- KORUM · Sprint 5.18b · Tope de la meta (decisiones 77 y 146, N26)
--
-- El Super-Admin puede fijar una meta máxima global (motor de reglas) y una propia de cada entidad (ficha 360º). Si la entidad tiene la suya, manda sobre la
-- global, más alta o más baja; si no, la global; con las dos vacías, sin límite (por defecto). Vale para toda meta que se publique desde entonces: campañas
-- con presupuesto, taquillas y ventas de vales. Lo ya publicado no cambia. No es una tarifa: no mueve `tariffsChangedAt` ni sale en las condiciones aceptadas.
-- El límite técnico de siempre (un entero de 32 bits) sigue siendo el techo de las dos.
-- =============================================================================

ALTER TABLE "GlobalConfig" ADD COLUMN "maxGoalCents" INTEGER;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_max_goal_check" CHECK ("maxGoalCents" IS NULL OR "maxGoalCents" > 0);

ALTER TABLE "Organization" ADD COLUMN "maxGoalCents" INTEGER;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_max_goal_check" CHECK ("maxGoalCents" IS NULL OR "maxGoalCents" > 0);
