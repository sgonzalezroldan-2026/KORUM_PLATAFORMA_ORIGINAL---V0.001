-- Sprint 5.25e (decisión 84; decisiones 258 a 262 del promotor del 2026-12-17): la entidad que recomienda a otra recibe sola un importe exento adicional para una
-- siguiente campaña cuando la recomendada publica su primera iniciativa. Es comisión que KORUM deja de cobrar, nunca dinero: no hay asientos. Se sigue como una
-- parte más de la exención (`ExemptionLot` de tipo `REFERRAL`), con el plazo de las demás y cerrándose al empezar el curso nuevo.

ALTER TYPE "ExemptionKind" ADD VALUE 'REFERRAL';
ALTER TYPE "ExemptionLotSource" ADD VALUE 'REFERRAL';

CREATE TYPE "ReferralRewardStatus" AS ENUM ('GRANTED', 'NOT_GRANTED', 'CANCELLED');
CREATE TYPE "ReferralRewardReason" AS ENUM ('PROGRAM_OFF', 'YEAR_CAP', 'REFERRER_SUSPENDED', 'REFERRER_LEAVING', 'REFERRER_CLOSED', 'FOR_PROFIT_SCHOOL', 'SAME_PEOPLE', 'SAME_NIF', 'RECIPROCAL');

-- Programa (motor de reglas globales): encendido o apagado, importe por defecto (100 €) y recomendaciones premiadas por entidad y curso (3).
ALTER TABLE "GlobalConfig"
  ADD COLUMN "referralProgramActive" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "referralExemptCents" INTEGER NOT NULL DEFAULT 10000,
  ADD COLUMN "referralRewardsPerYear" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_referral_rules_check"
  CHECK ("referralExemptCents" BETWEEN 100 AND 1000000 AND "referralRewardsPerYear" BETWEEN 1 AND 100);

-- Caché de lo que queda de la exención por recomendación vigente del curso (como `exemptRemainingCents` y `medalGrantAvailableCents`).
ALTER TABLE "Organization" ADD COLUMN "referralExemptRemainingCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_referral_exempt_check" CHECK ("referralExemptRemainingCents" >= 0);

-- Lo que usa cada campaña y lo que reservó al publicarse (se devuelve si se cancela o se devuelve).
ALTER TABLE "Initiative"
  ADD COLUMN "referralExemptAppliedCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "quotaReservedReferralCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_referral_exempt_check" CHECK ("referralExemptAppliedCents" >= 0 AND "quotaReservedReferralCents" >= 0);

-- El premio de cada recomendación: se decide una sola vez (concedido, sin premio con su motivo) y lo concedido solo puede anularse.
ALTER TABLE "EntityReferral"
  ADD COLUMN "rewardStatus" "ReferralRewardStatus",
  ADD COLUMN "rewardReason" "ReferralRewardReason",
  ADD COLUMN "rewardDecidedAt" TIMESTAMP(3),
  ADD COLUMN "rewardPeriod" TEXT,
  ADD COLUMN "rewardLotId" INTEGER,
  ADD COLUMN "rewardCancelledAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "EntityReferral_rewardLotId_key" ON "EntityReferral"("rewardLotId");
CREATE INDEX "EntityReferral_referrerOrganizationId_rewardPeriod_idx" ON "EntityReferral"("referrerOrganizationId", "rewardPeriod");
ALTER TABLE "EntityReferral" ADD CONSTRAINT "EntityReferral_rewardLotId_fkey" FOREIGN KEY ("rewardLotId") REFERENCES "ExemptionLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EntityReferral" ADD CONSTRAINT "EntityReferral_reward_shape_check" CHECK (
  ("rewardStatus" IS NULL AND "rewardReason" IS NULL AND "rewardDecidedAt" IS NULL AND "rewardLotId" IS NULL AND "rewardCancelledAt" IS NULL AND "rewardPeriod" IS NULL)
  OR ("rewardStatus" = 'NOT_GRANTED' AND "rewardReason" IS NOT NULL AND "rewardDecidedAt" IS NOT NULL AND "rewardLotId" IS NULL AND "rewardCancelledAt" IS NULL)
  OR ("rewardStatus" = 'GRANTED' AND "rewardReason" IS NULL AND "rewardDecidedAt" IS NOT NULL AND "rewardLotId" IS NOT NULL AND "rewardCancelledAt" IS NULL AND "rewardPeriod" IS NOT NULL)
  OR ("rewardStatus" = 'CANCELLED' AND "rewardReason" IS NULL AND "rewardDecidedAt" IS NOT NULL AND "rewardLotId" IS NOT NULL AND "rewardCancelledAt" IS NOT NULL AND "rewardPeriod" IS NOT NULL)
);

-- Quién recomendó a quién no se reescribe (5.25c). Del premio: decidido, no vuelve atrás ni cambia su parte, su curso ni su motivo; lo único que cambia es pasar de
-- concedido a anulado. La parte de un premio es una parte `REFERRAL` de la entidad que recomendó.
CREATE OR REPLACE FUNCTION entity_referral_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_lot record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."referrerOrganizationId" IS DISTINCT FROM OLD."referrerOrganizationId"
       OR NEW."referredOrganizationId" IS DISTINCT FROM OLD."referredOrganizationId"
       OR NEW."source" IS DISTINCT FROM OLD."source"
       OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
      RAISE EXCEPTION 'KORUM_IMMUTABLE: una recomendación no se reescribe' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."rewardStatus" IS NOT NULL THEN
      IF NEW."rewardDecidedAt" IS DISTINCT FROM OLD."rewardDecidedAt"
         OR NEW."rewardLotId" IS DISTINCT FROM OLD."rewardLotId"
         OR NEW."rewardPeriod" IS DISTINCT FROM OLD."rewardPeriod"
         OR NEW."rewardReason" IS DISTINCT FROM OLD."rewardReason"
         OR (NEW."rewardStatus" IS DISTINCT FROM OLD."rewardStatus" AND NOT (OLD."rewardStatus" = 'GRANTED' AND NEW."rewardStatus" = 'CANCELLED'))
         OR (OLD."rewardStatus" = 'CANCELLED' AND NEW."rewardCancelledAt" IS DISTINCT FROM OLD."rewardCancelledAt") THEN
        RAISE EXCEPTION 'KORUM_REFERRAL_REWARD: el premio de una recomendación ya decidido solo puede anularse' USING ERRCODE = 'restrict_violation';
      END IF;
    END IF;
  ELSIF NEW."rewardStatus" IS NOT NULL THEN
    RAISE EXCEPTION 'KORUM_REFERRAL_REWARD: una recomendación nace sin premio decidido' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."rewardLotId" IS NOT NULL AND (TG_OP = 'INSERT' OR OLD."rewardLotId" IS NULL) THEN
    SELECT "organizationId", "kind"::text AS kind, "source"::text AS source INTO v_lot FROM "ExemptionLot" WHERE "id" = NEW."rewardLotId";
    IF v_lot IS NULL OR v_lot."organizationId" <> NEW."referrerOrganizationId" OR v_lot.kind <> 'REFERRAL' OR v_lot.source <> 'REFERRAL' THEN
      RAISE EXCEPTION 'KORUM_REFERRAL_REWARD: la parte del premio es una exención por recomendación de quien recomendó' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER "EntityReferral_immutable" ON "EntityReferral";
CREATE TRIGGER "EntityReferral_immutable" BEFORE INSERT OR UPDATE ON "EntityReferral" FOR EACH ROW EXECUTE FUNCTION entity_referral_immutable();

-- Una parte de tipo `REFERRAL` solo nace de una recomendación, y una recomendación solo da partes de ese tipo; su importe, como mucho el máximo del motor de reglas.
CREATE FUNCTION exemption_lot_referral_shape() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."kind"::text = 'REFERRAL') <> (NEW."source"::text = 'REFERRAL') THEN
    RAISE EXCEPTION 'KORUM_REFERRAL_LOT: la exención por recomendación tiene su propio tipo y su propio origen' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."kind"::text = 'REFERRAL' AND NEW."grantedCents" > 1000000 THEN
    RAISE EXCEPTION 'KORUM_REFERRAL_LOT: una exención por recomendación no pasa de 10.000 euros' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW."kind" IS DISTINCT FROM OLD."kind" OR NEW."source" IS DISTINCT FROM OLD."source" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId") THEN
    RAISE EXCEPTION 'KORUM_REFERRAL_LOT: una parte no cambia de tipo, de origen ni de entidad' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "ExemptionLot_referral_shape" BEFORE INSERT OR UPDATE ON "ExemptionLot" FOR EACH ROW EXECUTE FUNCTION exemption_lot_referral_shape();

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b).
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['entity_referral_immutable()', 'exemption_lot_referral_shape()'] LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
