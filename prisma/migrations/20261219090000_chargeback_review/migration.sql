-- Sprint 5.19b · Contracargo de algo ya liquidado: revisión y decisión del Super-Admin (decisión 53; tasas, decisión 72).
--
-- Hasta ahora, un contracargo que llegaba con la campaña, el evento, la venta de vales o el Fondo ya liquidados lo asumía KORUM al momento
-- (`CHARGEBACK_LOSSES`). Desde este sprint:
--
-- 1. Lo que ya no estaba en la hucha queda en `CHARGEBACKS_IN_REVIEW` (por entidad) y abre un caso (`ChargebackCase`). A la entidad no se le descuenta nada.
--    También el contracargo de un cobro ya devuelto (`ALREADY_REFUNDED`): KORUM lo discute con el banco, pero nunca se reclama a la entidad.
-- 2. El Super-Admin lo cierra con su segundo factor: ganado ante el banco (el dinero vuelve a `PSP_CLEARING`), lo asume KORUM (`CHARGEBACK_LOSSES`) o se
--    reclama a la entidad lo que llegó a la campaña (`ORG_CLAIMS_RECEIVABLE`, que se cobra con el Sprint 5.20c; el resto, lo que era de KORUM, es pérdida).
-- 3. Las tasas de PAYCOMET por cada contracargo se asientan como coste (`CHARGEBACK_FEES_EXPENSE`) con el importe del motor de reglas, 0 € por defecto.
--
-- La base de datos vigila el caso: sus cifras no cambian, solo pasa de abierto a cerrado una vez, y cerrado tiene su resultado coherente y ya no cambia.

ALTER TYPE "LedgerAccount" ADD VALUE 'CHARGEBACKS_IN_REVIEW';
ALTER TYPE "LedgerAccount" ADD VALUE 'ORG_CLAIMS_RECEIVABLE';
ALTER TYPE "LedgerAccount" ADD VALUE 'CHARGEBACK_FEES_EXPENSE';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'CHARGEBACK_RESOLUTION';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'CHARGEBACK_FEE';
ALTER TYPE "OpsAlertType" ADD VALUE 'CHARGEBACK_IN_REVIEW';

-- 3 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "GlobalConfig" ADD COLUMN "chargebackFeeCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_chargeback_fee_check" CHECK ("chargebackFeeCents" BETWEEN 0 AND 100000);

-- 1 y 2 -----------------------------------------------------------------------------------------------------------------------------------------------
CREATE TYPE "ChargebackCaseKind" AS ENUM ('SETTLED', 'ALREADY_REFUNDED');
CREATE TYPE "ChargebackCaseStatus" AS ENUM ('OPEN', 'RESOLVED');
CREATE TYPE "ChargebackOutcome" AS ENUM ('WON', 'ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY');
CREATE TYPE "ChargebackClaimReason" AS ENUM ('EVENT_NOT_HELD', 'PURPOSE_NOT_MET', 'MISLEADING_CAMPAIGN', 'OTHER_BREACH');

CREATE TABLE "ChargebackCase" (
  "id" SERIAL NOT NULL,
  "contributionId" INTEGER NOT NULL,
  "organizationId" TEXT NOT NULL,
  "initiativeId" INTEGER NOT NULL,
  "kind" "ChargebackCaseKind" NOT NULL,
  "status" "ChargebackCaseStatus" NOT NULL DEFAULT 'OPEN',
  "chargedCents" INTEGER NOT NULL,
  "amountCents" INTEGER NOT NULL,
  "claimableCents" INTEGER NOT NULL,
  "fromEscrow" BOOLEAN NOT NULL DEFAULT false,
  "feeCents" INTEGER NOT NULL DEFAULT 0,
  "chargedAt" TIMESTAMP(3) NOT NULL,
  "openedAt" TIMESTAMP(3) NOT NULL,
  "entityAskedAt" TIMESTAMP(3),
  "outcome" "ChargebackOutcome",
  "claimReason" "ChargebackClaimReason",
  "claimedCents" INTEGER,
  "explanation" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "resolvedById" TEXT,
  "resultNotifiedAt" TIMESTAMP(3),

  CONSTRAINT "ChargebackCase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ChargebackCase_amounts_check" CHECK ("amountCents" > 0 AND "amountCents" <= "chargedCents" AND "claimableCents" BETWEEN 0 AND "amountCents" AND "feeCents" >= 0),
  -- El resultado solo se envía al cerrar y solo a una entidad a la que algo de ese dinero le llegó.
  CONSTRAINT "ChargebackCase_result_notice_check" CHECK ("resultNotifiedAt" IS NULL OR ("status" = 'RESOLVED' AND "claimableCents" > 0)),
  -- Solo se pide información a la entidad si algo de ese dinero le llegó.
  CONSTRAINT "ChargebackCase_asked_check" CHECK ("entityAskedAt" IS NULL OR "claimableCents" > 0),
  -- Ganar la disputa devuelve a PAYCOMET el cobro entero: solo se registra si lo que está en revisión es el cobro entero (si no, el resto se deshizo de campañas
  -- abiertas, de la bolsa del comercio o de los ingresos de KORUM al llegar el contracargo, y ese asiento no existe todavía).
  CONSTRAINT "ChargebackCase_won_check" CHECK ("outcome" IS DISTINCT FROM 'WON' OR "amountCents" = "chargedCents"),
  -- Lo que ya se había devuelto no lo recibió la entidad: no se le puede reclamar.
  CONSTRAINT "ChargebackCase_refunded_check" CHECK ("kind" <> 'ALREADY_REFUNDED' OR "claimableCents" = 0),
  CONSTRAINT "ChargebackCase_status_check" CHECK (
    ("status" = 'OPEN' AND "outcome" IS NULL AND "claimReason" IS NULL AND "claimedCents" IS NULL AND "explanation" IS NULL AND "resolvedAt" IS NULL AND "resolvedById" IS NULL)
    OR ("status" = 'RESOLVED' AND "outcome" IS NOT NULL AND "explanation" IS NOT NULL AND char_length("explanation") BETWEEN 20 AND 2000
        AND "resolvedAt" IS NOT NULL AND "resolvedAt" >= "openedAt" AND "resolvedById" IS NOT NULL)
  ),
  -- Se reclama siempre lo que llegó a la campaña, con un motivo de la lista; ningún otro cierre lleva motivo ni importe reclamado.
  CONSTRAINT "ChargebackCase_claim_check" CHECK (
    ("outcome" = 'CLAIMED_FROM_ENTITY' AND "claimReason" IS NOT NULL AND "claimableCents" > 0 AND "claimedCents" = "claimableCents")
    OR ("outcome" IS DISTINCT FROM 'CLAIMED_FROM_ENTITY' AND "claimReason" IS NULL AND "claimedCents" IS NULL)
  )
);

CREATE UNIQUE INDEX "ChargebackCase_contributionId_key" ON "ChargebackCase"("contributionId");
CREATE INDEX "ChargebackCase_status_openedAt_idx" ON "ChargebackCase"("status", "openedAt");
CREATE INDEX "ChargebackCase_organizationId_idx" ON "ChargebackCase"("organizationId");

ALTER TABLE "ChargebackCase" ADD CONSTRAINT "ChargebackCase_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ChargebackCase" ADD CONSTRAINT "ChargebackCase_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ChargebackCase" ADD CONSTRAINT "ChargebackCase_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Un caso es dinero: no se borra, sus cifras y su origen no cambian, solo se cierra una vez y cerrado ya no cambia nada.
CREATE OR REPLACE FUNCTION "chargeback_case_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Un caso de contracargo no se borra.' USING ERRCODE = 'check_violation';
  END IF;
  -- Un caso nace siempre abierto: se cierra después, con su asiento y su auditoría.
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'Un caso de contracargo nace abierto.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.*) IS NOT DISTINCT FROM ROW(OLD.*) THEN
    RETURN NEW;
  END IF;
  IF NEW."contributionId" <> OLD."contributionId" OR NEW."organizationId" <> OLD."organizationId" OR NEW."initiativeId" <> OLD."initiativeId"
     OR NEW."kind" <> OLD."kind" OR NEW."chargedCents" <> OLD."chargedCents" OR NEW."amountCents" <> OLD."amountCents" OR NEW."claimableCents" <> OLD."claimableCents"
     OR NEW."fromEscrow" <> OLD."fromEscrow" OR NEW."feeCents" <> OLD."feeCents" OR NEW."chargedAt" <> OLD."chargedAt" OR NEW."openedAt" <> OLD."openedAt"
     OR (OLD."entityAskedAt" IS NOT NULL AND NEW."entityAskedAt" IS DISTINCT FROM OLD."entityAskedAt") OR OLD."status" = 'RESOLVED' THEN
    RAISE EXCEPTION 'El caso de contracargo % ya no se puede cambiar.', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ChargebackCase_keep_history"
  BEFORE INSERT OR UPDATE OR DELETE ON "ChargebackCase"
  FOR EACH ROW
  EXECUTE FUNCTION "chargeback_case_keep_history"();

CREATE TRIGGER "ChargebackCase_no_truncate"
  BEFORE TRUNCATE ON "ChargebackCase"
  FOR EACH STATEMENT
  EXECUTE FUNCTION "chargeback_case_keep_history"();

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b), en el esquema donde se migra: no depende del de la conexión.
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'chargeback_case_keep_history()', v_schema);
END
$$;
