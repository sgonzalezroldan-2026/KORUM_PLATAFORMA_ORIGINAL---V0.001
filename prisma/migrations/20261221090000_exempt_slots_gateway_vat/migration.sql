-- Sprint 5.20a2 · Campañas al 0 %: tope por curso, IVA de PAYCOMET a cargo de la campaña, coste de PAYCOMET por entidad y «KORUM cubre la pasarela»
-- (decisiones 166 a 174 del promotor, CUMPLIMIENTO §8).
--
-- 1. Tope de campañas al 0 % por curso (decisiones 166 y 169 a 171): el global en el motor de reglas y, si la tiene, el de la entidad en su ficha 360º.
-- 2. Coste de PAYCOMET propio de una entidad (decisiones 167 y 172): porcentaje y fijo por cobro, los dos o ninguno; vacío, el global.
-- 3. La línea de la pasarela con el IVA encima (decisión 173): se fija al publicar y la base no deja cambiarla después. Lo ya publicado queda en `false`.
-- 4. «KORUM cubre la pasarela» (decisión 174): solo en una campaña con presupuesto publicada (recaudando o conseguida) y sin liquidación pedida; la marca va
--    siempre con su fecha. Lo que la tenía antes (la marca heredada) recibe la fecha de su última modificación.

ALTER TABLE "GlobalConfig" ADD COLUMN "exemptCampaignsPerYear" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_exempt_campaigns_per_year_check" CHECK ("exemptCampaignsPerYear" BETWEEN 0 AND 100);

ALTER TABLE "Organization"
  ADD COLUMN "exemptCampaignsPerYear" INTEGER,
  ADD COLUMN "gatewayPctBps" INTEGER,
  ADD COLUMN "gatewayFixedCents" INTEGER;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_exempt_campaigns_per_year_check" CHECK ("exemptCampaignsPerYear" IS NULL OR "exemptCampaignsPerYear" BETWEEN 0 AND 100);
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_gateway_rates_check"
  CHECK ((("gatewayPctBps" IS NULL) = ("gatewayFixedCents" IS NULL))
     AND ("gatewayPctBps" IS NULL OR "gatewayPctBps" BETWEEN 0 AND 10000)
     AND ("gatewayFixedCents" IS NULL OR "gatewayFixedCents" BETWEEN 0 AND 10000));

ALTER TABLE "Initiative"
  ADD COLUMN "gatewayVatOnTop" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "gatewayCoveredAt" TIMESTAMP(3),
  ADD COLUMN "gatewayCoveredById" TEXT;

UPDATE "Initiative" SET "gatewayCoveredAt" = "updatedAt" WHERE "absorbsGatewayCostByKorum" = true;

ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_gateway_vat_on_top_check" CHECK (NOT "gatewayVatOnTop" OR "format" = 'BUDGET');
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_gateway_covered_check"
  CHECK (("absorbsGatewayCostByKorum" = ("gatewayCoveredAt" IS NOT NULL))
     AND (NOT "absorbsGatewayCostByKorum" OR "format" = 'BUDGET')
     AND ("gatewayCoveredById" IS NULL OR "absorbsGatewayCostByKorum"));

CREATE OR REPLACE FUNCTION "initiative_gateway_terms_locked"() RETURNS trigger AS $$
BEGIN
  -- Lo publicado conserva cómo se calculó su línea de la pasarela (decisión 173).
  IF OLD."status" <> 'BUDGETING' AND NEW."gatewayVatOnTop" IS DISTINCT FROM OLD."gatewayVatOnTop" THEN
    RAISE EXCEPTION 'KORUM: una iniciativa publicada conserva cómo se calculó su pasarela (gatewayVatOnTop)' USING ERRCODE = 'check_violation';
  END IF;
  -- «KORUM cubre la pasarela» (decisión 174): solo mientras recauda o está conseguida y nadie ha pedido su liquidación.
  IF NEW."absorbsGatewayCostByKorum" IS DISTINCT FROM OLD."absorbsGatewayCostByKorum" THEN
    IF NEW."status" NOT IN ('FUNDRAISING', 'GOAL_REACHED') OR NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» solo cambia en una campaña recaudando o conseguida' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "EscrowPayout" p WHERE p."initiativeId" = NEW."id") THEN
      RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» no cambia con la liquidación ya pedida' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Initiative_gateway_terms_locked"
  BEFORE UPDATE OF "gatewayVatOnTop", "absorbsGatewayCostByKorum" ON "Initiative"
  FOR EACH ROW EXECUTE FUNCTION "initiative_gateway_terms_locked"();

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b), en el esquema donde se migra: no depende del de la conexión.
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'initiative_gateway_terms_locked()', v_schema);
END
$$;
