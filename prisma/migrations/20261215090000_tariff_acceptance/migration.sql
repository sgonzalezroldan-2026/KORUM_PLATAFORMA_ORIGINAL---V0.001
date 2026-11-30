-- =============================================================================
-- KORUM · Sprint 5.18 · Tarifas aceptadas en cada campaña y guardadas al publicar (N9, decisión 87)
--
-- 1. Una taquilla o una venta de vales guarda los Gastos de gestión digital con los que se publicó (`digitalFeeFixedCents`, `digitalFeeBps`): la compra los
--    lee de la campaña y no de la tarifa actual de la entidad, así que el Super-Admin puede cambiar las tarifas cuando quiera y lo publicado conserva lo
--    aceptado. Ya publicada, la base de datos no deja cambiarlos. Las que ya existen toman la tarifa que tiene hoy su entidad, que es la de su publicación:
--    hasta este sprint la consola no dejaba cambiarla con una venta abierta.
-- 2. `TariffAcceptance` guarda las condiciones económicas que aceptó quien firma (tarifa e importes en euros, con su huella), quién y cuándo, y cuál se aplicó
--    al publicarse (solo una por campaña). Es la prueba de lo aceptado: no se cambia ni se borra antes de 6 años.
-- 3. `InitiativeTextVersion` guarda el texto público de una campaña que ya recaudaba tal como estaba antes de cambiarse (`L-096`), con las mismas guardas.
-- 4. `tariffsChangedAt` en `GlobalConfig` (la página de precios dice desde cuándo valen las tarifas generales) y en `Organization` (el Estudio avisa si un
--    borrador se guardó antes del último cambio). El global toma la fecha del último cambio de reglas que conste en la auditoría, si lo hay.
-- Antes del piloto (6.2) no hay entidades reales.
-- =============================================================================

CREATE TYPE "TariffAcceptancePurpose" AS ENUM ('PUBLISH', 'REVIEW');

ALTER TABLE "GlobalConfig" ADD COLUMN "tariffsChangedAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "tariffsChangedAt" TIMESTAMP(3);
-- Lo concedido se respeta durante su plazo (decisión 87): bajar el importe sin comisión o subir el tope anual del mantenimiento a mitad de curso espera aquí a la
-- renovación del curso siguiente; lo que mejora vale al momento.
ALTER TABLE "Organization" ADD COLUMN "exemptLimitNextCents" INTEGER, ADD COLUMN "maintAnnualCapNextCents" INTEGER;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_next_course_check" CHECK (("exemptLimitNextCents" IS NULL OR "exemptLimitNextCents" >= 0) AND ("maintAnnualCapNextCents" IS NULL OR "maintAnnualCapNextCents" >= 0));

UPDATE "GlobalConfig" SET "tariffsChangedAt" = (SELECT max("occurredAt") FROM "AuditLog" WHERE "action" = 'rules.global_updated') WHERE "id" = 'GLOBAL';

-- 1. Gastos de gestión digital de cada taquilla y venta de vales -------------------------------------------------------------------------------
ALTER TABLE "Initiative" ADD COLUMN "digitalFeeFixedCents" INTEGER, ADD COLUMN "digitalFeeBps" INTEGER;

UPDATE "Initiative" i
   SET "digitalFeeFixedCents" = CASE WHEN i."ticketSubtype" = 'VOUCHER' THEN o."voucherFeeFixedCents" ELSE o."ticketFeeFixedCents" END,
       "digitalFeeBps"        = CASE WHEN i."ticketSubtype" = 'VOUCHER' THEN o."voucherFeeBps" ELSE o."ticketFeeBps" END
  FROM "Organization" o
 WHERE o."id" = i."organizationId" AND i."format" = 'TICKETING';

-- Los dos a la vez o ninguno, solo en taquilla y vales, y dentro de lo que admite la consola.
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_digital_fee_check"
  CHECK ((("digitalFeeFixedCents" IS NULL) = ("digitalFeeBps" IS NULL))
     AND ("digitalFeeFixedCents" IS NULL OR "format" = 'TICKETING')
     AND ("digitalFeeFixedCents" IS NULL OR "digitalFeeFixedCents" >= 0)
     AND ("digitalFeeBps" IS NULL OR "digitalFeeBps" BETWEEN 0 AND 10000));

-- Publicada, su tarifa ya no cambia (decisión 87). Y ninguna taquilla o venta de vales sale de borrador sin ella, entre por donde entre (el Estudio y la publicación
-- ya la escriben; una fila escrita a mano, por ejemplo la semilla, toma la de su entidad en ese momento): la compra nunca cae en la tarifa de hoy de la entidad.
CREATE OR REPLACE FUNCTION "initiative_digital_fee_locked"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" <> 'BUDGETING' AND OLD."digitalFeeFixedCents" IS NOT NULL
     AND (NEW."digitalFeeFixedCents" IS DISTINCT FROM OLD."digitalFeeFixedCents" OR NEW."digitalFeeBps" IS DISTINCT FROM OLD."digitalFeeBps") THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: los Gastos de gestión digital de una campaña publicada no cambian (Initiative %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."format" = 'TICKETING' AND NEW."status" <> 'BUDGETING' AND NEW."digitalFeeFixedCents" IS NULL THEN
    SELECT CASE WHEN NEW."ticketSubtype" = 'VOUCHER' THEN o."voucherFeeFixedCents" ELSE o."ticketFeeFixedCents" END,
           CASE WHEN NEW."ticketSubtype" = 'VOUCHER' THEN o."voucherFeeBps" ELSE o."ticketFeeBps" END
      INTO NEW."digitalFeeFixedCents", NEW."digitalFeeBps"
      FROM "Organization" o WHERE o."id" = NEW."organizationId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Initiative_digital_fee_locked"
  BEFORE INSERT OR UPDATE ON "Initiative"
  FOR EACH ROW EXECUTE FUNCTION "initiative_digital_fee_locked"();

-- 2. Condiciones aceptadas ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE "TariffAcceptance" (
  "id" SERIAL NOT NULL,
  "initiativeId" INTEGER NOT NULL,
  "organizationId" TEXT NOT NULL,
  "purpose" "TariffAcceptancePurpose" NOT NULL,
  "reviewId" INTEGER,
  "acceptedById" TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL,
  "termsJson" JSONB NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "goalCents" INTEGER NOT NULL,
  "commissionCents" INTEGER NOT NULL,
  "maintFeeCents" INTEGER NOT NULL,
  "gatewayCents" INTEGER NOT NULL,
  "totalRetainedCents" INTEGER NOT NULL,
  "publishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TariffAcceptance_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TariffAcceptance_amounts_check" CHECK ("goalCents" > 0 AND "commissionCents" >= 0 AND "maintFeeCents" >= 0 AND "gatewayCents" >= 0 AND "totalRetainedCents" >= 0),
  CONSTRAINT "TariffAcceptance_review_check" CHECK (("purpose" = 'REVIEW') = ("reviewId" IS NOT NULL)),
  CONSTRAINT "TariffAcceptance_fingerprint_check" CHECK (char_length("fingerprint") BETWEEN 1 AND 4000)
);

CREATE INDEX "TariffAcceptance_initiativeId_id_idx" ON "TariffAcceptance"("initiativeId", "id");
CREATE INDEX "TariffAcceptance_organizationId_idx" ON "TariffAcceptance"("organizationId");
-- Una campaña se publica una vez: una sola aceptación aplicada.
CREATE UNIQUE INDEX "TariffAcceptance_one_published" ON "TariffAcceptance"("initiativeId") WHERE "publishedAt" IS NOT NULL;

ALTER TABLE "TariffAcceptance" ADD CONSTRAINT "TariffAcceptance_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TariffAcceptance" ADD CONSTRAINT "TariffAcceptance_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Lo aceptado no se retoca: solo se marca una vez cuándo se aplicó. Se puede borrar 6 años después del cierre del ejercicio, como el resto del expediente (tabla de
-- plazos, regla 1: lo de 2026, desde el 1 de enero de 2033).
CREATE OR REPLACE FUNCTION "tariff_acceptance_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: las condiciones aceptadas no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF CURRENT_TIMESTAMP >= date_trunc('year', OLD."acceptedAt") + INTERVAL '7 years' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'KORUM_IMMUTABLE: unas condiciones aceptadas no se borran antes de su plazo' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."publishedAt" IS NOT NULL OR NEW."publishedAt" IS NULL
     OR NEW."id" IS DISTINCT FROM OLD."id" OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."purpose" IS DISTINCT FROM OLD."purpose" OR NEW."reviewId" IS DISTINCT FROM OLD."reviewId"
     OR NEW."acceptedById" IS DISTINCT FROM OLD."acceptedById" OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt"
     OR NEW."termsJson" IS DISTINCT FROM OLD."termsJson" OR NEW."fingerprint" IS DISTINCT FROM OLD."fingerprint"
     OR NEW."goalCents" IS DISTINCT FROM OLD."goalCents" OR NEW."commissionCents" IS DISTINCT FROM OLD."commissionCents"
     OR NEW."maintFeeCents" IS DISTINCT FROM OLD."maintFeeCents" OR NEW."gatewayCents" IS DISTINCT FROM OLD."gatewayCents"
     OR NEW."totalRetainedCents" IS DISTINCT FROM OLD."totalRetainedCents" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: unas condiciones aceptadas solo se marcan como aplicadas, una vez (TariffAcceptance %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "TariffAcceptance_keep_history"
  BEFORE UPDATE OR DELETE ON "TariffAcceptance"
  FOR EACH ROW EXECUTE FUNCTION "tariff_acceptance_keep_history"();
CREATE TRIGGER "TariffAcceptance_no_truncate"
  BEFORE TRUNCATE ON "TariffAcceptance"
  FOR EACH STATEMENT EXECUTE FUNCTION "tariff_acceptance_keep_history"();

-- 3. Textos anteriores de una campaña que recaudaba ---------------------------------------------------------------------------------------------
CREATE TABLE "InitiativeTextVersion" (
  "id" SERIAL NOT NULL,
  "initiativeId" INTEGER NOT NULL,
  "organizationId" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "rewardEnabled" BOOLEAN NOT NULL,
  "rewardText" TEXT,
  "showPublicBreakdown" BOOLEAN NOT NULL,
  "plaqueEnabled" BOOLEAN NOT NULL,
  "targetFamiliesPerCourse" INTEGER NOT NULL,
  "validFrom" TIMESTAMP(3),
  "replacedAt" TIMESTAMP(3) NOT NULL,
  "replacedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InitiativeTextVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InitiativeTextVersion_dates_check" CHECK ("validFrom" IS NULL OR "validFrom" <= "replacedAt")
);

CREATE INDEX "InitiativeTextVersion_initiativeId_id_idx" ON "InitiativeTextVersion"("initiativeId", "id");
CREATE INDEX "InitiativeTextVersion_organizationId_idx" ON "InitiativeTextVersion"("organizationId");

ALTER TABLE "InitiativeTextVersion" ADD CONSTRAINT "InitiativeTextVersion_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeTextVersion" ADD CONSTRAINT "InitiativeTextVersion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION "initiative_text_version_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: los textos anteriores de las campañas no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' AND CURRENT_TIMESTAMP >= date_trunc('year', OLD."replacedAt") + INTERVAL '7 years' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'KORUM_IMMUTABLE: el texto anterior de una campaña no se cambia ni se borra antes de su plazo (InitiativeTextVersion %)', OLD."id" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "InitiativeTextVersion_keep_history"
  BEFORE UPDATE OR DELETE ON "InitiativeTextVersion"
  FOR EACH ROW EXECUTE FUNCTION "initiative_text_version_keep_history"();
CREATE TRIGGER "InitiativeTextVersion_no_truncate"
  BEFORE TRUNCATE ON "InitiativeTextVersion"
  FOR EACH STATEMENT EXECUTE FUNCTION "initiative_text_version_keep_history"();

-- `search_path` fijo en las funciones nuevas (como desde el Sprint 5.10b): la de la tarifa lee "Organization" y ninguna depende del de la conexión ni de pg_temp.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['initiative_digital_fee_locked()', 'tariff_acceptance_keep_history()', 'initiative_text_version_keep_history()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
