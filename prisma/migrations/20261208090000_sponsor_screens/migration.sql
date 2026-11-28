-- =============================================================================
-- KORUM · Sprint 5.16b · Comercios en dos modos: pantallas y pago (N4)
--
-- 1. Datos del comercio que recibe la entidad en los dos modos (decisión 52): su dirección (obligatoria en los pagos nuevos, decisión 114) y su página
--    web (opcional). En publicidad, la razón social y el domicilio fiscal de su factura, solo si son distintos del nombre y de la dirección.
-- 2. Agradecimiento con el nombre en el modo donación (decisión 23): solo si la entidad lo activa. Por defecto, apagado.
-- La aceptación de las condiciones para comercios se guarda en `LegalAcceptance` con el cobro del comercio (`contributionId`), como la de las familias.
-- =============================================================================

ALTER TABLE "Sponsor" ADD COLUMN "address" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Sponsor" ADD COLUMN "website" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Sponsor" ADD COLUMN "billingName" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Sponsor" ADD COLUMN "billingAddress" TEXT NOT NULL DEFAULT '';
-- La web, si la hay, es una dirección http(s): nunca otro esquema que un enlace del panel pudiera ejecutar.
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_website_check" CHECK ("website" = '' OR "website" ~ '^https?://[^\s]+$');

ALTER TABLE "Organization" ADD COLUMN "sponsorThanksEnabled" BOOLEAN NOT NULL DEFAULT false;
-- Un comercio que dona y cuyo nombre la entidad quita del agradecimiento (porque lo pide o porque no es adecuado): vale para todas sus donaciones.
ALTER TABLE "Sponsor" ADD COLUMN "thanksHiddenAt" TIMESTAMP(3);

-- 3. La aceptación de un pago que nunca se cobró. Desde este sprint, el inicio del pago de un comercio guarda su aceptación con el cobro pendiente; si el
--    comercio no llega a pagar, la purga de los 30 días lo borra con su cobro y, con él, esa aceptación, que no acredita nada (como la de un alta sin
--    verificar). Solo si el cobro sigue pendiente o fallido, no movió dinero y su comercio empezó a pagar hace más de 30 días (el plazo de la purga): una
--    aceptación de un pago cobrado, o de uno que aún puede completarse, no se borra nunca por esta vía.
CREATE OR REPLACE FUNCTION "legal_acceptance_delete_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: las aceptaciones de los textos legales no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."source" IN ('alta', 'cuenta')
     AND OLD."userId" IS NOT NULL
     AND EXISTS (SELECT 1 FROM "User" u WHERE u."id" = OLD."userId" AND u."emailVerified" = false AND u."gdprAnonymizedAt" IS NULL) THEN
    RETURN OLD;
  END IF;
  IF OLD."organizationId" IS NOT NULL
     AND EXISTS (SELECT 1 FROM "Organization" o WHERE o."id" = OLD."organizationId" AND o."archivedAt" IS NOT NULL AND o."archivedAt" <= CURRENT_TIMESTAMP - INTERVAL '6 years') THEN
    RETURN OLD;
  END IF;
  IF OLD."source" = 'pago'
     AND OLD."contributionId" IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM "Contribution" c
       WHERE c."id" = OLD."contributionId"
         AND c."status" IN ('PENDING', 'FAILED')
         AND NOT EXISTS (SELECT 1 FROM "LedgerJournal" j WHERE j."contributionId" = c."id")
         AND NOT EXISTS (SELECT 1 FROM "EscrowPayoutSplit" ps WHERE ps."contributionId" = c."id")
         AND NOT EXISTS (SELECT 1 FROM "WalletTransaction" w WHERE w."contributionId" = c."id")
         AND EXISTS (SELECT 1 FROM "Sponsor" s WHERE s."id" = c."sponsorId" AND s."paidAt" IS NULL AND s."createdAt" <= CURRENT_TIMESTAMP - INTERVAL '30 days')
     ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'KORUM_IMMUTABLE: una aceptación de un texto legal solo se borra con el alta sin verificar a la que pertenece, con el pago de un comercio que nunca se cobró o 6 años después del cierre de su entidad (LegalAcceptance %)', OLD."id" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'legal_acceptance_delete_guard()', v_schema);
END;
$$;
