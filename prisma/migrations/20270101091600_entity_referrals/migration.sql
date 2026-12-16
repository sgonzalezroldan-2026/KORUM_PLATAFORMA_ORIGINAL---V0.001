-- Sprint 5.25c (R-25, decisión 84): cada entidad tiene su código de recomendación y queda quién recomendó a quién. No mueve dinero (la exención es del 5.25e).

-- El código lo genera la base: así lo tienen las entidades que ya existen y las que se crean por cualquier camino (alta, semilla). `random()` basta: el código se comparte a
-- propósito y solo sirve para anotar quién invitó; 32^6 combinaciones sin 0/O ni 1/I, con la unicidad de la columna detrás.
CREATE FUNCTION korum_new_referral_code() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT 'REC-' || string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '') FROM generate_series(1, 6)
$$;

ALTER TABLE "Organization" ADD COLUMN "referralCode" TEXT NOT NULL DEFAULT korum_new_referral_code();
CREATE UNIQUE INDEX "Organization_referralCode_key" ON "Organization"("referralCode");

CREATE TYPE "ReferralSource" AS ENUM ('SIGNUP', 'SETTINGS');

CREATE TABLE "EntityReferral" (
    "id" SERIAL NOT NULL,
    "referrerOrganizationId" TEXT NOT NULL,
    "referredOrganizationId" TEXT NOT NULL,
    "source" "ReferralSource" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EntityReferral_pkey" PRIMARY KEY ("id"),
    -- Una entidad no se recomienda a sí misma.
    CONSTRAINT "EntityReferral_not_self_check" CHECK ("referrerOrganizationId" <> "referredOrganizationId")
);

-- Una sola recomendación por entidad nueva.
CREATE UNIQUE INDEX "EntityReferral_referredOrganizationId_key" ON "EntityReferral"("referredOrganizationId");
CREATE INDEX "EntityReferral_referrerOrganizationId_idx" ON "EntityReferral"("referrerOrganizationId");

ALTER TABLE "EntityReferral" ADD CONSTRAINT "EntityReferral_referrerOrganizationId_fkey" FOREIGN KEY ("referrerOrganizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityReferral" ADD CONSTRAINT "EntityReferral_referredOrganizationId_fkey" FOREIGN KEY ("referredOrganizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Quién recomendó a quién y cuándo no se reescribe (lo que el 5.25e añada va en otras columnas).
CREATE FUNCTION entity_referral_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."referrerOrganizationId" IS DISTINCT FROM OLD."referrerOrganizationId"
     OR NEW."referredOrganizationId" IS DISTINCT FROM OLD."referredOrganizationId"
     OR NEW."source" IS DISTINCT FROM OLD."source"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: una recomendación no se reescribe' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "EntityReferral_immutable" BEFORE UPDATE ON "EntityReferral" FOR EACH ROW EXECUTE FUNCTION entity_referral_immutable();

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b).
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['korum_new_referral_code()', 'entity_referral_immutable()'] LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
