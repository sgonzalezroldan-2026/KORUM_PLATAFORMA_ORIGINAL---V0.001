-- Sprint 5.20a2 (auditoría financiera, pasada final): «KORUM cubre la pasarela» (decisión 174) no cambia en una campaña cuya línea de la pasarela no está
-- dentro de su meta. Son las publicadas antes con «KORUM asume la pasarela» del modelo anterior (como la #8 de la semilla): su meta es el proyecto sin la
-- pasarela, así que quitarles la marca haría que la liquidación retuviera una pasarela que nunca se pidió a las familias y el proyecto recibiría menos de lo
-- que dice su ficha. Misma cuenta que `gatewayLineInGoal` (`src/core/finance/gateway-cover-rules.ts`): presupuesto + instalación + reserva (redondeada al
-- céntimo, la mitad hacia arriba) + comisión + mantenimiento + pasarela, frente a la meta. Misma función que la migración anterior, con esa comprobación más.
CREATE OR REPLACE FUNCTION "initiative_gateway_terms_locked"() RETURNS trigger AS $$
BEGIN
  -- Lo publicado conserva cómo se calculó su línea de la pasarela (decisión 173).
  IF OLD."status" <> 'BUDGETING' AND NEW."gatewayVatOnTop" IS DISTINCT FROM OLD."gatewayVatOnTop" THEN
    RAISE EXCEPTION 'KORUM: una iniciativa publicada conserva cómo se calculó su pasarela (gatewayVatOnTop)' USING ERRCODE = 'check_violation';
  END IF;
  -- «KORUM cubre la pasarela» (decisión 174): solo mientras recauda o está conseguida, sin rehacerse por votación, sin que nadie haya pedido su liquidación
  -- y con la línea de la pasarela dentro de la meta.
  IF NEW."absorbsGatewayCostByKorum" IS DISTINCT FROM OLD."absorbsGatewayCostByKorum" THEN
    IF NEW."status" NOT IN ('FUNDRAISING', 'GOAL_REACHED') OR NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» solo cambia en una campaña recaudando o conseguida' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "ResizePoll" r WHERE r."initiativeId" = NEW."id" AND r."status" = 'CLOSED_APPROVED') THEN
      RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» no cambia en una campaña rehecha por votación' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "EscrowPayout" p WHERE p."initiativeId" = NEW."id") THEN
      RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» no cambia con la liquidación ya pedida' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."costMatCents"::bigint + NEW."costInstCents"
        + round(((NEW."costMatCents"::bigint + NEW."costInstCents") * NEW."contingencyBps")::numeric / 10000)::bigint
        + NEW."bracketFeeCents" + NEW."maintFeeCents" + NEW."gatewayFeeCents" > NEW."goalCents" THEN
      RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» no cambia en una campaña con la pasarela fuera de su meta' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b), en el esquema donde se migra: no depende del de la conexión.
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'initiative_gateway_terms_locked()', v_schema);
END
$$;
