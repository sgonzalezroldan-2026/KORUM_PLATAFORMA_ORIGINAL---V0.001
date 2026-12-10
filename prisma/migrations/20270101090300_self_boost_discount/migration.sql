-- Sprint 5.21 · El Auto-Impulso deja de ser dinero de KORUM en la hucha y pasa a ser una bonificación comercial sobre su comisión (decisiones 81 y 236 a 240).
--
-- Antes (Sprint 5.2): KORUM inyectaba en la hucha lo que faltaba (aportación `SELF_BOOST` y asiento `SELF_BOOST_INJECTION` contra `AUTO_BOOST_EXPENSE`), y ese
-- dinero sumaba a lo recaudado. Ahora (decisión 239): el Super-Admin lo deja «armado» en una campaña con presupuesto que recauda, sin que nadie lo vea; al
-- cerrar en su fecha, cuando ya no entra ningún pago, si las familias no llegaron a la meta y lo que falta cabe en el tope de la decisión 81, la campaña pasa a
-- conseguida con una **bonificación comercial** igual a lo que falta, que KORUM descuenta de su comisión al liquidar: la entidad recibe lo mismo que si las
-- familias hubieran llegado y la factura de la liquidación lleva la comisión entera y, debajo, la bonificación en negativo, con el IVA solo sobre lo que queda.
-- Lo recaudado sigue siendo solo dinero real (decisión 240): la bonificación no entra en la hucha, no suma a lo recaudado ni al contador de aportaciones.
--
-- 1. Campos de la campaña: cuándo y quién la armó, y la bonificación aplicada al cerrar (importe y momento).
-- 2. Las reglas que la base vigila: solo en una campaña con presupuesto; aplicada solo al pasar de recaudando a conseguida y por lo que falta exacto; nunca más
--    que la comisión de la campaña; quitada solo si un contracargo la reabre o KORUM devuelve el dinero de la campaña suspendida; nunca cambia con una
--    liquidación aprobada; con ella puesta, lo recaudado no pasa de lo que faltaba (nadie paga después de la bonificación: un cobro que el banco confirma tarde
--    entra y se devuelve en la misma transacción, así que se mira al confirmar); y «KORUM cubre la pasarela» no cambia con ella puesta (cambiaría su tope).
-- 3. Ya no nacen aportaciones `SELF_BOOST` ni asientos `SELF_BOOST_INJECTION` (los valores siguen en los tipos para leer lo antiguo).
-- 4. Fuera la casilla de si el Auto-Impulso se veía en público (decisión 236: la ficha lo dice siempre, sin importe) y su ajuste de la consola.
-- 5. La línea de factura de la bonificación.

-- 5. Un valor nuevo de un tipo no se usa en la misma migración: aquí solo se añade.
ALTER TYPE "InvoiceLineKind" ADD VALUE 'SELF_BOOST_DISCOUNT';

-- 1.
ALTER TABLE "Initiative" ADD COLUMN "selfBoostArmedAt" TIMESTAMP(3);
ALTER TABLE "Initiative" ADD COLUMN "selfBoostArmedById" TEXT;
ALTER TABLE "Initiative" ADD COLUMN "selfBoostCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Initiative" ADD COLUMN "selfBoostAppliedAt" TIMESTAMP(3);

-- 2. Lo que se comprueba en cada fila.
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_self_boost_check" CHECK (
  "selfBoostCents" >= 0
  AND ("selfBoostCents" > 0) = ("selfBoostAppliedAt" IS NOT NULL)
  AND ("selfBoostArmedAt" IS NULL) = ("selfBoostArmedById" IS NULL)
  AND ("selfBoostArmedAt" IS NULL OR "format" = 'BUDGET')
  AND ("selfBoostCents" = 0 OR ("selfBoostArmedAt" IS NOT NULL AND "selfBoostCents" <= "bracketFeeCents"))
);

-- 2. Lo que se comprueba en cada cambio.
CREATE OR REPLACE FUNCTION "initiative_self_boost_guard"() RETURNS trigger AS $$
BEGIN
  -- Armar o desarmar: solo mientras recauda, sin cambiar a la vez de estado.
  IF NEW."selfBoostArmedAt" IS DISTINCT FROM OLD."selfBoostArmedAt" OR NEW."selfBoostArmedById" IS DISTINCT FROM OLD."selfBoostArmedById" THEN
    IF OLD."status" <> 'FUNDRAISING' OR NEW."status" <> 'FUNDRAISING' THEN
      RAISE EXCEPTION 'KORUM: el Auto-Impulso solo se arma o se desarma en una campaña que recauda' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW."selfBoostCents" <> OLD."selfBoostCents" THEN
    IF OLD."selfBoostCents" = 0 THEN
      -- Aplicarla: al cerrar en su fecha, de recaudando a conseguida, por lo que falta exacto.
      IF OLD."status" <> 'FUNDRAISING' OR NEW."status" <> 'GOAL_REACHED' THEN
        RAISE EXCEPTION 'KORUM: la bonificación del Auto-Impulso solo se aplica al cerrar una campaña que recaudaba' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."raisedCents"::bigint + NEW."selfBoostCents" <> NEW."goalCents" THEN
        RAISE EXCEPTION 'KORUM: la bonificación del Auto-Impulso es exactamente lo que falta para la meta' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW."selfBoostCents" = 0 THEN
      -- Quitarla: cuando un contracargo la reabre, o cuando KORUM devuelve el dinero de la campaña suspendida (ya no se consigue).
      IF OLD."status" <> 'GOAL_REACHED' OR NEW."status" NOT IN ('FUNDRAISING', 'REFUNDING', 'CANCELLED') THEN
        RAISE EXCEPTION 'KORUM: la bonificación del Auto-Impulso solo se quita al reabrir la campaña o al devolver su dinero' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      RAISE EXCEPTION 'KORUM: la bonificación del Auto-Impulso no cambia de importe' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "EscrowPayout" p WHERE p."initiativeId" = NEW."id" AND p."status" IN ('APPROVED', 'PROCESSING', 'EXECUTED', 'FAILED')) THEN
      RAISE EXCEPTION 'KORUM: la bonificación del Auto-Impulso no cambia con la liquidación aprobada' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- Reabierta o devuelta, sin bonificación: ya no se consigue.
  IF OLD."status" = 'GOAL_REACHED' AND NEW."status" IN ('FUNDRAISING', 'REFUNDING', 'CANCELLED') AND NEW."selfBoostCents" > 0 THEN
    RAISE EXCEPTION 'KORUM: una campaña reabierta o devuelta no conserva la bonificación del Auto-Impulso' USING ERRCODE = 'check_violation';
  END IF;
  -- Su tope depende de lo que KORUM paga de PAYCOMET (decisión 81).
  IF OLD."selfBoostCents" > 0 AND NEW."selfBoostCents" = OLD."selfBoostCents" AND NEW."absorbsGatewayCostByKorum" IS DISTINCT FROM OLD."absorbsGatewayCostByKorum" THEN
    RAISE EXCEPTION 'KORUM: «KORUM cubre la pasarela» no cambia con la bonificación del Auto-Impulso aplicada' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Initiative_self_boost_guard" BEFORE UPDATE ON "Initiative" FOR EACH ROW EXECUTE FUNCTION "initiative_self_boost_guard"();

-- Nadie paga después de la bonificación (decisión 239): con ella puesta, lo recaudado más la bonificación no pasa de la meta. Se mira al confirmar la
-- transacción, con la fila como queda: un cobro que el banco confirma tarde suma y se devuelve en la misma transacción.
CREATE OR REPLACE FUNCTION "initiative_self_boost_no_more_money"() RETURNS trigger AS $$
DECLARE
  v_raised integer;
  v_goal integer;
  v_boost integer;
BEGIN
  SELECT "raisedCents", "goalCents", "selfBoostCents" INTO v_raised, v_goal, v_boost FROM "Initiative" WHERE "id" = NEW."id";
  IF FOUND AND v_boost > 0 AND v_raised::bigint + v_boost > v_goal THEN
    RAISE EXCEPTION 'KORUM: una campaña con la bonificación del Auto-Impulso no recibe más dinero' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "Initiative_self_boost_no_more_money" AFTER UPDATE ON "Initiative" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW."selfBoostCents" > 0) EXECUTE FUNCTION "initiative_self_boost_no_more_money"();

-- 3.
CREATE OR REPLACE FUNCTION "contribution_no_self_boost"() RETURNS trigger AS $$
BEGIN
  IF NEW."type" = 'SELF_BOOST' THEN
    RAISE EXCEPTION 'KORUM: el Auto-Impulso ya no es una aportación: es una bonificación sobre la comisión de KORUM' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Contribution_no_self_boost" BEFORE INSERT ON "Contribution" FOR EACH ROW EXECUTE FUNCTION "contribution_no_self_boost"();

CREATE OR REPLACE FUNCTION "ledger_journal_no_self_boost"() RETURNS trigger AS $$
BEGIN
  IF NEW."kind" = 'SELF_BOOST_INJECTION' THEN
    RAISE EXCEPTION 'KORUM: el Auto-Impulso ya no mete dinero de KORUM en la hucha' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "LedgerJournal_no_self_boost" BEFORE INSERT ON "LedgerJournal" FOR EACH ROW EXECUTE FUNCTION "ledger_journal_no_self_boost"();

-- 4.
ALTER TABLE "Contribution" DROP COLUMN "publiclyDisclosed";
DELETE FROM "PlatformSetting" WHERE "key" = 'autoBoost.publicDisclosureDefault';

-- `search_path` fijo, con pg_temp al final, en las funciones nuevas (como desde el Sprint 5.10b).
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['initiative_self_boost_guard()', 'initiative_self_boost_no_more_money()', 'contribution_no_self_boost()', 'ledger_journal_no_self_boost()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
