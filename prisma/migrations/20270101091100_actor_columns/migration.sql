-- Sprint 5.11c (N45) · Columnas que guardan quién hizo algo.
--
-- Inventario completo en `tests/unit/actor-columns.spec.ts`, con el plazo de cada una en la tabla de plazos (§3.10). Esta migración hace dos cosas:
--
-- 1. **Retira las columnas que nadie lee** y cuyo autor ya queda en el registro de auditoría con la misma acción (minimización: la persona estaba dos veces):
--    `Initiative.gatewayCoveredById` (initiative.gateway_covered), `Initiative.closedEarlyById` (initiative.status_changed, motivo CLOSED_EARLY_BY_ENTITY), `Initiative.selfBoostArmedById`
--    (selfboost.armed), `Organization.kybReviewedById` (kyb.verified / kyb.rejected), `Organization.debtFullDeductionById` (entity_debt.full_deduction_on),
--    `Organization.sponsorVatDeclaredById` (sponsor.mode_changed), `PlatformSetting.updatedById` y `PlatformSecret.updatedById` (settings.setting.updated, settings.setting.cleared, settings.secret.updated y PRICING_ALERT_ACKNOWLEDGED). La auditoría se
--    desvincula de la cuenta a los 6 años desde el cierre del ejercicio; estas columnas no tenían plazo. Las fechas (`*At`) se quedan: dicen qué pasó, no quién.
--    La lista `pricing.acknowledgements` deja de guardar `acknowledgedById` por lo mismo: la aplicación ya no lo lee y lo quita al guardar la lista otra vez.
-- 2. **«KORUM cubre la pasarela» (decisión 174):** la fecha `gatewayCoveredAt` solo cambia con la marca, así que, igual que ella, deja de poder cambiar en
--    cuanto se pide la liquidación. Antes se podía reescribir sin tocar la marca con acceso directo a la base.
--
-- Hasta ahora no hay datos reales (sin cobros reales hasta el 6.1): retirar las columnas no pierde ninguna información que no esté en la auditoría.

-- 1 · Initiative -----------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "Initiative" DROP CONSTRAINT "Initiative_gateway_covered_check";
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_gateway_covered_check"
  CHECK (("absorbsGatewayCostByKorum" = ("gatewayCoveredAt" IS NOT NULL)) AND (NOT "absorbsGatewayCostByKorum" OR "format" = 'BUDGET'));

ALTER TABLE "Initiative" DROP CONSTRAINT "Initiative_self_boost_check";
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_self_boost_check" CHECK (
  "selfBoostCents" >= 0
  AND ("selfBoostCents" > 0) = ("selfBoostAppliedAt" IS NOT NULL)
  AND ("selfBoostArmedAt" IS NULL OR "format" = 'BUDGET')
  AND ("selfBoostCents" = 0 OR ("selfBoostArmedAt" IS NOT NULL AND "selfBoostCents" <= "bracketFeeCents"))
);

-- La misma guarda de la migración `20270101090300_self_boost_discount`, sin la columna de quién lo armó.
CREATE OR REPLACE FUNCTION "initiative_self_boost_guard"() RETURNS trigger AS $$
BEGIN
  -- Armar o desarmar: solo mientras recauda, sin cambiar a la vez de estado.
  IF NEW."selfBoostArmedAt" IS DISTINCT FROM OLD."selfBoostArmedAt" THEN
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

ALTER TABLE "Initiative" DROP COLUMN "gatewayCoveredById";
ALTER TABLE "Initiative" DROP COLUMN "closedEarlyById";
ALTER TABLE "Initiative" DROP COLUMN "selfBoostArmedById";

-- La misma guarda de la migración `20261221090200_gateway_cover_line_outside_goal`, con la fecha de la cobertura: solo cambia junto con la marca (que ya no cambia con
-- la liquidación pedida, ni en una campaña rehecha por votación). La regla de la tabla ya ata la fecha a la marca; esto impide moverla con la marca puesta.
CREATE OR REPLACE FUNCTION "initiative_gateway_terms_locked"() RETURNS trigger AS $$
BEGIN
  -- Lo publicado conserva cómo se calculó su línea de la pasarela (decisión 173).
  IF OLD."status" <> 'BUDGETING' AND NEW."gatewayVatOnTop" IS DISTINCT FROM OLD."gatewayVatOnTop" THEN
    RAISE EXCEPTION 'KORUM: una iniciativa publicada conserva cómo se calculó su pasarela (gatewayVatOnTop)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."gatewayCoveredAt" IS DISTINCT FROM OLD."gatewayCoveredAt" AND NEW."absorbsGatewayCostByKorum" IS NOT DISTINCT FROM OLD."absorbsGatewayCostByKorum" THEN
    RAISE EXCEPTION 'KORUM: la fecha de «KORUM cubre la pasarela» solo cambia al ponerla o quitarla' USING ERRCODE = 'check_violation';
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

DROP TRIGGER "Initiative_gateway_terms_locked" ON "Initiative";
CREATE TRIGGER "Initiative_gateway_terms_locked"
  BEFORE UPDATE OF "gatewayVatOnTop", "absorbsGatewayCostByKorum", "gatewayCoveredAt" ON "Initiative"
  FOR EACH ROW EXECUTE FUNCTION "initiative_gateway_terms_locked"();

-- 2 · Organization ---------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "Organization" DROP CONSTRAINT "Organization_sponsor_mode_check";
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_sponsor_mode_check" CHECK (("sponsorMode" = 'DONATION') = ("sponsorVatDeclaredAt" IS NULL));
ALTER TABLE "Organization" DROP CONSTRAINT "Organization_debt_full_deduction_check";
ALTER TABLE "Organization" DROP CONSTRAINT "Organization_debtFullDeductionById_fkey";
ALTER TABLE "Organization" DROP COLUMN "debtFullDeductionById";
ALTER TABLE "Organization" DROP COLUMN "sponsorVatDeclaredById";
ALTER TABLE "Organization" DROP COLUMN "kybReviewedById";

-- 3 · Ajustes de la plataforma ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "PlatformSetting" DROP COLUMN "updatedById";
ALTER TABLE "PlatformSecret" DROP COLUMN "updatedById";

-- 4 · Lista de avisos de precios ya guardada: sin `acknowledgedById` (quién la aceptó sigue en la auditoría, PRICING_ALERT_ACKNOWLEDGED).
UPDATE "PlatformSetting"
SET "valueJson" = (SELECT COALESCE(jsonb_agg(item - 'acknowledgedById'), '[]'::jsonb) FROM jsonb_array_elements("valueJson") AS item),
    "version" = "version" + 1
WHERE "key" = 'pricing.acknowledgements' AND jsonb_typeof("valueJson") = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements("valueJson") AS item WHERE item ? 'acknowledgedById');

-- 5 · Documentos del titular: la guarda de `20261204090000_entity_compliance`, que además deja desvincularlos de las cuentas (quién lo subió y de quién es) una
-- vez borrado su fichero a su plazo, y nada más en ese cambio. La purga semanal lo hace (`unlinkExpiredActors`). Nunca se cambia una cuenta por otra.
CREATE OR REPLACE FUNCTION "kyb_document_append_only"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un documento KYB no se borra (KybDocument %).', OLD."id";
  END IF;
  IF NEW."uploadedById" IS DISTINCT FROM OLD."uploadedById" OR NEW."holderUserId" IS DISTINCT FROM OLD."holderUserId" THEN
    IF (NEW."uploadedById" IS DISTINCT FROM OLD."uploadedById" AND NEW."uploadedById" IS NOT NULL)
       OR (NEW."holderUserId" IS DISTINCT FROM OLD."holderUserId" AND NEW."holderUserId" IS NOT NULL)
       OR NEW."replacedAt" IS DISTINCT FROM OLD."replacedAt"
       OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."kind" IS DISTINCT FROM OLD."kind"
       OR NEW."fileId" IS DISTINCT FROM OLD."fileId" OR NEW."holder" IS DISTINCT FROM OLD."holder"
       OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
       OR NOT EXISTS (SELECT 1 FROM "FileAsset" f WHERE f."id" = NEW."fileId" AND f."deletedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'Un documento KYB solo deja de estar unido a una cuenta con su fichero ya borrado, y sin ningún otro cambio (KybDocument %).', OLD."id";
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."replacedAt" IS NOT NULL OR NEW."replacedAt" IS NULL
     OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."fileId" IS DISTINCT FROM OLD."fileId" OR NEW."holder" IS DISTINCT FROM OLD."holder"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'Un documento KYB solo puede marcarse como sustituido, una vez (KybDocument %).', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- El fichero de un documento del titular: la guarda de `20261114090000_entity_settings_kyb`, que además deja vaciar quién lo subió una vez borrado (nunca
-- cambiarlo por otra cuenta, ni a la vez que otra cosa).
CREATE OR REPLACE FUNCTION "kyb_file_asset_guard"() RETURNS trigger AS $$
DECLARE
  doc RECORD;
BEGIN
  SELECT k."replacedAt", o."archivedAt" INTO doc FROM "KybDocument" k JOIN "Organization" o ON o."id" = k."organizationId" WHERE k."fileId" = OLD."id";
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'El fichero de un documento KYB no se borra (FileAsset %).', OLD."id";
  END IF;
  IF NEW."uploadedById" IS DISTINCT FROM OLD."uploadedById"
     AND (NEW."uploadedById" IS NOT NULL OR OLD."deletedAt" IS NULL OR NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt") THEN
    RAISE EXCEPTION 'El fichero de un documento KYB no cambia de sitio ni de dueño (FileAsset %).', OLD."id";
  END IF;
  IF NEW."bucket" IS DISTINCT FROM OLD."bucket" OR NEW."objectKey" IS DISTINCT FROM OLD."objectKey" OR NEW."visibility" IS DISTINCT FROM OLD."visibility"
     OR NEW."purpose" IS DISTINCT FROM OLD."purpose" OR NEW."mimeType" IS DISTINCT FROM OLD."mimeType" OR NEW."sizeBytes" IS DISTINCT FROM OLD."sizeBytes"
     OR NEW."sha256" IS DISTINCT FROM OLD."sha256" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'El fichero de un documento KYB no cambia de sitio ni de dueño (FileAsset %).', OLD."id";
  END IF;
  IF OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL AND doc."replacedAt" IS NULL AND doc."archivedAt" IS NULL THEN
    RAISE EXCEPTION 'El documento KYB vigente de una entidad activa no se borra (FileAsset %).', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 6 · De quién es el documento de identidad: «la otra persona firmante» lleva su cuenta al entregarse, pero esa cuenta se vacía con el fichero ya borrado
-- (punto 5). La regla pasa de la restricción, que valía siempre, a una guarda al crear el documento; después, solo la guarda del punto 5 la deja vaciar.
ALTER TABLE "KybDocument" DROP CONSTRAINT "KybDocument_holder_check";
ALTER TABLE "KybDocument" ADD CONSTRAINT "KybDocument_holder_check" CHECK (
  ("kind" = 'REPRESENTATIVE_ID' OR ("holder" IS NULL AND "holderUserId" IS NULL))
  AND ("holderUserId" IS NULL OR "holder" = 'OTHER_SIGNER')
);

CREATE FUNCTION "kyb_document_holder_on_insert"() RETURNS trigger AS $$
BEGIN
  IF NEW."holder" = 'OTHER_SIGNER' AND NEW."holderUserId" IS NULL THEN
    RAISE EXCEPTION 'El documento de la otra persona firmante se entrega con su cuenta (KybDocument_holder_check).';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "KybDocument_holder_on_insert"
  BEFORE INSERT ON "KybDocument"
  FOR EACH ROW
  EXECUTE FUNCTION "kyb_document_holder_on_insert"();

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b): CREATE OR REPLACE sin `SET` lo quita, así que se vuelve a fijar.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['initiative_self_boost_guard()', 'initiative_gateway_terms_locked()', 'kyb_document_append_only()', 'kyb_file_asset_guard()', 'kyb_document_holder_on_insert()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
