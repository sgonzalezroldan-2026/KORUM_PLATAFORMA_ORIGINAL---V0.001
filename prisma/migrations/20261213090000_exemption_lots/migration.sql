-- =============================================================================
-- KORUM · Sprint 5.18a2 · Exenciones sin comisión que caducan y tope de descuento por campaña (N28, N29)
--
-- 1. Caducidad (decisiones 135 y 137): el importe exento por defecto y la beca de medalla se siguen por partes (`ExemptionLot`), cada una con su importe y su
--    plazo: el exento del curso y la beca repuesta cuentan desde el 1 de septiembre del curso, el del alta desde el alta y la diferencia de una subida de nivel
--    desde la subida. Vale `exemptionValidityMonths` meses de fecha a fecha, hasta las 23:59 de España del último día (`expiresAt` es el primer instante en
--    que ya no vale). `ExemptionLotUse` guarda lo que cada campaña reservó de cada parte: si la campaña se cancela o se devuelve, vuelve a su parte solo si aún
--    no ha caducado. Las cachés de la entidad (`exemptRemainingCents`, `medalGrantAvailableCents`) siguen siendo la suma de lo que queda de sus partes vigentes.
-- 2. Tope de descuento por campaña (decisión 136): global en el motor de reglas y copia por entidad (tarifa propia en la ficha 360º), 1.500 € y el 50 % de lo
--    que recibe la entidad por defecto; manda el menor.
-- Lo que las entidades ya tienen pasa a una parte `BALANCE` de su curso, desde el 1 de septiembre del curso (o desde el alta, si es posterior), y las reservas
-- abiertas de ese curso apuntan a ella para poder devolverse. Antes del piloto (Sprint 6.2) no hay entidades reales.
-- =============================================================================

CREATE TYPE "ExemptionKind" AS ENUM ('DEFAULT', 'MEDAL');
CREATE TYPE "ExemptionLotSource" AS ENUM ('COURSE_RENEWAL', 'ENTITY_SIGNUP', 'MEDAL_LEVEL_UP', 'BALANCE');

ALTER TABLE "GlobalConfig"
  ADD COLUMN "exemptionValidityMonths" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "exemptCapPerCampaignCents" INTEGER NOT NULL DEFAULT 150000,
  ADD COLUMN "exemptCapPerCampaignBps" INTEGER NOT NULL DEFAULT 5000;

ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_exemption_rules_check"
  CHECK ("exemptionValidityMonths" BETWEEN 1 AND 12 AND "exemptCapPerCampaignCents" >= 0 AND "exemptCapPerCampaignBps" BETWEEN 0 AND 10000);

ALTER TABLE "Organization"
  ADD COLUMN "exemptCapPerCampaignCents" INTEGER NOT NULL DEFAULT 150000,
  ADD COLUMN "exemptCapPerCampaignBps" INTEGER NOT NULL DEFAULT 5000;

ALTER TABLE "Organization" ADD CONSTRAINT "Organization_exempt_cap_check"
  CHECK ("exemptCapPerCampaignCents" >= 0 AND "exemptCapPerCampaignBps" BETWEEN 0 AND 10000 AND "exemptRemainingCents" >= 0);

CREATE TABLE "ExemptionLot" (
  "id" SERIAL NOT NULL,
  "organizationId" TEXT NOT NULL,
  "kind" "ExemptionKind" NOT NULL,
  "source" "ExemptionLotSource" NOT NULL,
  "period" TEXT,
  "grantedCents" INTEGER NOT NULL,
  "remainingCents" INTEGER NOT NULL,
  "startsAt" TIMESTAMP(3) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "expiredAt" TIMESTAMP(3),
  "expiredCents" INTEGER NOT NULL DEFAULT 0,
  "reminderSentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExemptionLot_pkey" PRIMARY KEY ("id"),
  -- Lo que queda nunca pasa de lo concedido; una parte caducada se queda a 0 y lo perdido va a `expiredCents`; el plazo siempre termina después de empezar.
  CONSTRAINT "ExemptionLot_amounts_check" CHECK ("grantedCents" >= 0 AND "remainingCents" >= 0 AND "remainingCents" <= "grantedCents" AND "expiredCents" >= 0 AND "expiredCents" <= "grantedCents"),
  CONSTRAINT "ExemptionLot_expired_check" CHECK ("expiredAt" IS NULL OR "remainingCents" = 0),
  CONSTRAINT "ExemptionLot_dates_check" CHECK ("expiresAt" > "startsAt")
);

CREATE TABLE "ExemptionLotUse" (
  "id" SERIAL NOT NULL,
  "lotId" INTEGER NOT NULL,
  "initiativeId" INTEGER NOT NULL,
  "amountCents" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "releasedAt" TIMESTAMP(3),
  "creditedCents" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "ExemptionLotUse_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ExemptionLotUse_amounts_check" CHECK ("amountCents" > 0 AND "creditedCents" >= 0 AND "creditedCents" <= "amountCents" AND ("releasedAt" IS NOT NULL OR "creditedCents" = 0))
);

CREATE INDEX "ExemptionLot_organizationId_kind_expiredAt_idx" ON "ExemptionLot"("organizationId", "kind", "expiredAt");
CREATE INDEX "ExemptionLot_expiredAt_expiresAt_idx" ON "ExemptionLot"("expiredAt", "expiresAt");
CREATE INDEX "ExemptionLotUse_initiativeId_releasedAt_idx" ON "ExemptionLotUse"("initiativeId", "releasedAt");
CREATE INDEX "ExemptionLotUse_lotId_idx" ON "ExemptionLotUse"("lotId");

ALTER TABLE "ExemptionLot" ADD CONSTRAINT "ExemptionLot_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExemptionLotUse" ADD CONSTRAINT "ExemptionLotUse_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "ExemptionLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExemptionLotUse" ADD CONSTRAINT "ExemptionLotUse_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Lo que las entidades ya tienen: una parte por tipo con lo concedido en su curso y lo que les queda. El plazo cuenta desde el 1 de septiembre del curso (o el
-- alta, si es posterior) y termina a las 00:00 de España del día siguiente al último, a los 3 meses de fecha a fecha (PostgreSQL ajusta el día a fin de mes).
WITH base AS (
  SELECT o."id", o."quotaPeriod", o."exemptLimitCents", o."exemptRemainingCents", o."medalGrantAvailableCents", o."medalGrantCourseCents",
         GREATEST(
           CASE WHEN o."quotaPeriod" ~ '^[0-9]{4}-[0-9]{4}$' THEN make_date(substring(o."quotaPeriod" FROM 1 FOR 4)::int, 9, 1) ELSE (o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Madrid')::date END,
           (o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Madrid')::date
         ) AS start_day
    FROM "Organization" o
)
INSERT INTO "ExemptionLot" ("organizationId", "kind", "source", "period", "grantedCents", "remainingCents", "startsAt", "expiresAt")
SELECT b."id", parts.kind::"ExemptionKind", 'BALANCE', b."quotaPeriod", parts.granted, parts.remaining,
       (b.start_day::timestamp AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC',
       (((b.start_day + interval '3 months')::date + 1)::timestamp AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'UTC'
  FROM base b
  CROSS JOIN LATERAL (VALUES
    ('DEFAULT', GREATEST(b."exemptLimitCents", b."exemptRemainingCents"), b."exemptRemainingCents"),
    ('MEDAL', GREATEST(b."medalGrantCourseCents", b."medalGrantAvailableCents"), b."medalGrantAvailableCents")
  ) AS parts(kind, granted, remaining)
 WHERE parts.granted > 0;

-- Las reservas abiertas del curso de la entidad apuntan a su parte, para que una cancelación las devuelva (solo si la parte aún vale).
INSERT INTO "ExemptionLotUse" ("lotId", "initiativeId", "amountCents", "createdAt")
SELECT l."id", i."id", CASE l."kind" WHEN 'DEFAULT' THEN i."quotaReservedExemptCents" ELSE i."quotaReservedMedalCents" END, i."quotaReservedAt"
  FROM "Initiative" i
  JOIN "Organization" o ON o."id" = i."organizationId"
  JOIN "ExemptionLot" l ON l."organizationId" = i."organizationId" AND l."source" = 'BALANCE' AND l."period" IS NOT DISTINCT FROM o."quotaPeriod"
 WHERE i."quotaReservedAt" IS NOT NULL AND i."quotaReleasedAt" IS NULL AND i."quotaReservedPeriod" IS NOT DISTINCT FROM o."quotaPeriod"
   AND CASE l."kind" WHEN 'DEFAULT' THEN i."quotaReservedExemptCents" ELSE i."quotaReservedMedalCents" END > 0;
