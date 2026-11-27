-- =============================================================================
-- KORUM · Sprint 5.15 · Aceptación en el pago y devoluciones de 14 días (N13, N14, N15)
--
-- 1. Cada pago de una familia guarda las condiciones que aceptó con la casilla (decisión 48): una aceptación `pago` por pago, también sin cuenta.
-- 2. Mi Hucha: desde cuándo corren sus 14 días (`activatedAt`, el primer pago confirmado) y los motivos nuevos de cancelación (decisiones 106 y 107).
-- 3. La gestión de un cobro de Mi Hucha que se cancela en sus 14 días vuelve como devolución parcial (`PLEDGE_FEE_WITHDRAWAL`): solo la gestión, nunca la
--    donación (decisión 38).
-- 4. Donación mínima de 5 € (decisión 73): los importes rápidos de una entidad por debajo vuelven a los de partida.
-- =============================================================================

-- 2. Motivos nuevos de cancelación de una aportación mensual -----------------------------------------------------------------------------------
ALTER TYPE "PledgeStatusReason" ADD VALUE 'SERVICE_DISABLED';
ALTER TYPE "PledgeStatusReason" ADD VALUE 'WITHDRAWAL_REQUEST';

-- 1. Aceptación de las condiciones en cada pago ------------------------------------------------------------------------------------------------
ALTER TABLE "LegalAcceptance" ADD COLUMN "contributionId" INTEGER;
CREATE UNIQUE INDEX "LegalAcceptance_contributionId_key" ON "LegalAcceptance"("contributionId");
ALTER TABLE "LegalAcceptance" ADD CONSTRAINT "LegalAcceptance_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LegalAcceptance" DROP CONSTRAINT "LegalAcceptance_source_check";
ALTER TABLE "LegalAcceptance" ADD CONSTRAINT "LegalAcceptance_source_check" CHECK ("source" IN ('alta', 'cuenta', 'hucha', 'pago'));
-- Una aceptación de un pago va siempre con su pago, y solo ella.
ALTER TABLE "LegalAcceptance" ADD CONSTRAINT "LegalAcceptance_payment_check" CHECK (("source" = 'pago') = ("contributionId" IS NOT NULL));

-- Una aceptación no se reescribe: lo único que admite sigue siendo quedar sin cuenta detrás (`ON DELETE SET NULL` o la desvinculación por plazo). El pago no cambia.
CREATE OR REPLACE FUNCTION "legal_acceptance_keep_history"() RETURNS trigger AS $$
BEGIN
  IF NEW."userId" IS NULL
     AND NEW."id" = OLD."id"
     AND NEW."organizationId" IS NOT DISTINCT FROM OLD."organizationId"
     AND NEW."contributionId" IS NOT DISTINCT FROM OLD."contributionId"
     AND NEW."document" = OLD."document"
     AND NEW."locale" = OLD."locale"
     AND NEW."version" = OLD."version"
     AND NEW."source" = OLD."source"
     AND NEW."acceptedAt" = OLD."acceptedAt"
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'KORUM_IMMUTABLE: una aceptación de un texto legal no se reescribe (LegalAcceptance %)', OLD."id" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

-- 2. Mi Hucha: desde cuándo corren sus 14 días ------------------------------------------------------------------------------------------------
ALTER TABLE "WalletSubscription" ADD COLUMN "activatedAt" TIMESTAMP(3);
-- Las que ya empezaron: el momento del cobro de su primer mes, según su asiento.
UPDATE "WalletSubscription" ws
SET "activatedAt" = (
  SELECT lj."occurredAt"
  FROM "LedgerJournal" lj
  JOIN "Contribution" c ON c."id" = lj."contributionId"
  WHERE c."walletSubscriptionId" = ws."id" AND c."pledgeCycle" = 1 AND lj."kind" = 'PAYIN_DONATION'
  ORDER BY lj."occurredAt" ASC
  LIMIT 1
)
WHERE ws."status" <> 'PENDING';

-- 3. La gestión de Mi Hucha devuelta en sus 14 días ------------------------------------------------------------------------------------------------
ALTER TABLE "PartialRefund" DROP CONSTRAINT "PartialRefund_figures_check";
ALTER TABLE "PartialRefund" DROP CONSTRAINT "PartialRefund_reason_check";
ALTER TABLE "PartialRefund" ADD CONSTRAINT "PartialRefund_reason_check" CHECK ("reason" IN ('VOUCHER_SALE_CANCELLED', 'VOUCHER_VALIDITY_SHORTENED', 'PLEDGE_FEE_WITHDRAWAL'));
-- Una de vales devuelve vales (y lo que salió a la hucha); la de Mi Hucha, solo la gestión: ningún vale y nada de la hucha de la campaña.
ALTER TABLE "PartialRefund" ADD CONSTRAINT "PartialRefund_figures_check" CHECK (
  "escrowCents" >= 0 AND "feeCents" >= 0 AND "amountCents" > 0 AND "amountCents" = "escrowCents" + "feeCents"
  AND (
    ("reason" = 'PLEDGE_FEE_WITHDRAWAL' AND "vouchers" = 0 AND "escrowCents" = 0)
    OR ("reason" <> 'PLEDGE_FEE_WITHDRAWAL' AND "vouchers" > 0)
  )
);

-- 4. Donación mínima de 5 € ----------------------------------------------------------------------------------------------------------------------
UPDATE "Organization"
SET "donationPresetsCents" = ARRAY[1000, 2500, 5000]::INTEGER[], "defaultDonationIdx" = 1
WHERE EXISTS (SELECT 1 FROM unnest("donationPresetsCents") AS preset(value) WHERE preset.value < 500);

-- `search_path` fijo en la función redefinida (como en los Sprints 5.10b y 5.10d).
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.legal_acceptance_keep_history() SET search_path = %I, pg_catalog, pg_temp', v_schema, v_schema);
END
$$;
