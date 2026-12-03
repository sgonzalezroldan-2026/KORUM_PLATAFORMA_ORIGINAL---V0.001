-- Sprint 5.20a2 (auditoría financiera): «KORUM cubre la pasarela» (decisión 174) no cambia en una campaña rehecha por votación. Sus líneas se repartieron con la
-- marca que tenía al cerrarse la votación (`resizedFigures`); cambiarla después haría que la liquidación retuviera (o dejara de retener) una pasarela que ya no está
-- en su meta, y la ficha dejaría de cuadrar. Misma función que la migración anterior, con esa comprobación más.
CREATE OR REPLACE FUNCTION "initiative_gateway_terms_locked"() RETURNS trigger AS $$
BEGIN
  -- Lo publicado conserva cómo se calculó su línea de la pasarela (decisión 173).
  IF OLD."status" <> 'BUDGETING' AND NEW."gatewayVatOnTop" IS DISTINCT FROM OLD."gatewayVatOnTop" THEN
    RAISE EXCEPTION 'KORUM: una iniciativa publicada conserva cómo se calculó su pasarela (gatewayVatOnTop)' USING ERRCODE = 'check_violation';
  END IF;
  -- «KORUM cubre la pasarela» (decisión 174): solo mientras recauda o está conseguida, sin rehacerse por votación y sin que nadie haya pedido su liquidación.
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
