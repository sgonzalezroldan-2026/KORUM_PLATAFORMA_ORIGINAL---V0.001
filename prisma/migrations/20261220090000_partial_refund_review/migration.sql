-- Sprint 5.19c · Devoluciones parciales retenidas: revisión en la consola (N27, decisión 156).
--
-- Una devolución parcial (lo no gastado de unos vales o la gestión de Mi Hucha) que quedó retenida (`ON_HOLD`) por un contracargo, una devolución por otro
-- importe o una liquidación que ya repartió el cobro la resuelve el Super-Admin tras revisarla con PAYCOMET:
--   · liberarla: vuelve a pendiente y la tarea la envía (antes, la base no dejaba `ON_HOLD → PENDING`; ahora solo con la marca de la revisión);
--   · anularla: queda `CANCELLED` para siempre, con su contra-asiento, y el aviso pendiente se asienta por el camino de siempre.
-- Quién lo hizo y por qué queda en la auditoría; la fila guarda cuándo y qué se decidió.

ALTER TYPE "PartialRefundStatus" ADD VALUE 'CANCELLED';

ALTER TABLE "PartialRefund" ADD COLUMN "reviewedAt" TIMESTAMP(3);
ALTER TABLE "PartialRefund" ADD COLUMN "reviewOutcome" TEXT;

-- El valor nuevo del tipo no se puede usar en esta misma migración: las comprobaciones comparan el estado como texto.
ALTER TABLE "PartialRefund" ADD CONSTRAINT "PartialRefund_review_check" CHECK (
  ("reviewOutcome" IS NULL) = ("reviewedAt" IS NULL)
  AND ("reviewOutcome" IS NULL OR "reviewOutcome" IN ('RELEASED', 'CANCELLED'))
  AND (("status"::text = 'CANCELLED') = ("reviewOutcome" IS NOT DISTINCT FROM 'CANCELLED'))
);

-- Una devolución es dinero: sus cifras no se reescriben, no se borra y su estado solo avanza:
--   aprobada → (retenida) → devuelta; retenida → pendiente, solo liberada en una revisión nueva; retenida → anulada, para siempre.
-- Una retenida no vuelve a pendiente sin esa marca: se enviaría a Paycomet aunque el banco ya hubiera retirado el cobro.
CREATE OR REPLACE FUNCTION "partial_refund_keep_history"() RETURNS trigger AS $$
DECLARE
  v_new_review boolean;
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Una devolución parcial no se borra.' USING ERRCODE = 'check_violation';
  END IF;
  -- Una revisión nueva lleva una fecha posterior a la anterior (una liberada puede volver a retenerse y revisarse otra vez).
  v_new_review := NEW."reviewedAt" IS NOT NULL AND (OLD."reviewedAt" IS NULL OR NEW."reviewedAt" > OLD."reviewedAt");
  IF NEW."contributionId" <> OLD."contributionId" OR NEW."initiativeId" <> OLD."initiativeId" OR NEW."organizationId" <> OLD."organizationId" OR NEW."reason" <> OLD."reason"
     OR NEW."vouchers" <> OLD."vouchers" OR NEW."amountCents" <> OLD."amountCents" OR NEW."escrowCents" <> OLD."escrowCents" OR NEW."feeCents" <> OLD."feeCents"
     OR NEW."createdAt" <> OLD."createdAt" OR (OLD."status" = 'REFUNDED' AND (NEW."status" <> 'REFUNDED' OR NEW."refundedAt" IS DISTINCT FROM OLD."refundedAt"))
     OR OLD."status"::text = 'CANCELLED'
     OR (OLD."status" = 'ON_HOLD' AND NEW."status" = 'PENDING' AND NOT (v_new_review AND NEW."reviewOutcome" = 'RELEASED' AND OLD."sendingAt" IS NULL AND NEW."sendingAt" IS NULL))
     -- Una retenida no se reserva para enviarse; solo pierde la reserva que traía (un rechazo de PAYCOMET o una persona que comprobó que no salió).
     OR (OLD."status" = 'ON_HOLD' AND NEW."status" = 'ON_HOLD' AND NEW."sendingAt" IS DISTINCT FROM OLD."sendingAt" AND NEW."sendingAt" IS NOT NULL)
     OR (NEW."status"::text = 'CANCELLED' AND NOT (OLD."status" = 'ON_HOLD' AND v_new_review AND NEW."reviewOutcome" = 'CANCELLED' AND OLD."sendingAt" IS NULL))
     OR ((NEW."reviewedAt" IS DISTINCT FROM OLD."reviewedAt" OR NEW."reviewOutcome" IS DISTINCT FROM OLD."reviewOutcome")
         AND NOT (OLD."status" = 'ON_HOLD' AND (NEW."status" = 'PENDING' OR NEW."status"::text = 'CANCELLED'))) THEN
    RAISE EXCEPTION 'Una devolución parcial no se reescribe (PartialRefund %).', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b), en el esquema donde se migra: no depende del de la conexión.
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'partial_refund_keep_history()', v_schema);
END
$$;
