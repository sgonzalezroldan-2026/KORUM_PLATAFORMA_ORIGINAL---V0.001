-- Sprint 5.20c2 (revisión de la segunda pasada final): lo que sobraba de un pago de deuda que ya se devolvió no se puede dar después por retirado por un
-- contracargo: el contracargo de un pago con lo que sobraba ya devuelto deja esa marca vacía (lo pierde KORUM o el banco solo retira lo que quedaba). Al revés sí
-- (retirado por el contracargo y devuelto después, que lo pierde KORUM). Misma función que en 20261226090100, con esa comprobación más.
CREATE OR REPLACE FUNCTION "entity_debt_payment_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un pago de deuda no se borra (EntityDebtPayment %).', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'Un pago de deuda nace pendiente.';
    END IF;
    IF NEW."debtId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "EntityDebt" d WHERE d."id" = NEW."debtId" AND d."organizationId" = NEW."organizationId") THEN
      RAISE EXCEPTION 'El pago no es de una deuda de su entidad (EntityDebt %).', NEW."debtId";
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."debtId" IS DISTINCT FROM OLD."debtId" OR NEW."paycometOrder" IS DISTINCT FROM OLD."paycometOrder"
     OR NEW."paymentMethod" IS DISTINCT FROM OLD."paymentMethod" OR NEW."amountCents" IS DISTINCT FROM OLD."amountCents" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."locale" IS DISTINCT FROM OLD."locale" OR (NEW."payerUserId" IS DISTINCT FROM OLD."payerUserId" AND NEW."payerUserId" IS NOT NULL) THEN
    RAISE EXCEPTION 'El pago de deuda % no se edita.', OLD."id";
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PENDING' AND NEW."status" IN ('COMPLETED', 'FAILED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" = 'COMPLETED')
    OR (OLD."status" = 'COMPLETED' AND NEW."status" = 'CHARGEBACK')
  ) THEN
    RAISE EXCEPTION 'El pago de deuda % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  IF OLD."status" IN ('COMPLETED', 'CHARGEBACK') AND (
       NEW."appliedCents" IS DISTINCT FROM OLD."appliedCents" OR NEW."excessCents" IS DISTINCT FROM OLD."excessCents"
    OR NEW."completedAt" IS DISTINCT FROM OLD."completedAt" OR NEW."paycometAuthCode" IS DISTINCT FROM OLD."paycometAuthCode"
    OR (OLD."excessRefundedAt" IS NOT NULL AND NEW."excessRefundedAt" IS DISTINCT FROM OLD."excessRefundedAt")
    OR (OLD."excessCancelledAt" IS NOT NULL AND NEW."excessCancelledAt" IS DISTINCT FROM OLD."excessCancelledAt")
    OR (OLD."excessRefundedAt" IS NOT NULL AND OLD."excessCancelledAt" IS NULL AND NEW."excessCancelledAt" IS NOT NULL)
    OR (OLD."chargebackAt" IS NOT NULL AND NEW."chargebackAt" IS DISTINCT FROM OLD."chargebackAt")
  ) THEN
    RAISE EXCEPTION 'Lo cobrado del pago de deuda % ya no se cambia.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', current_schema(), 'entity_debt_payment_guard()', current_schema());
END
$$;
