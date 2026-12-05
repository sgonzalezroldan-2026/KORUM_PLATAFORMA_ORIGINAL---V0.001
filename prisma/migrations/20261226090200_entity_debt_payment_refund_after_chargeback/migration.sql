-- Sprint 5.20c2 (revisión de la primera pasada final): la devolución de lo que sobraba de un pago de deuda puede confirmarse **después** de su contracargo,
-- si se había pedido antes de que llegara y PAYCOMET la hizo. Entonces quedan las dos marcas: el contracargo la dio por retirada por el banco
-- (`excessCancelledAt`) y también se devolvió (`excessRefundedAt`); ese dinero salió dos veces y lo pierde KORUM (asiento
-- `debt-payment:refund-after-chargeback:{pedido}`). Lo demás no cambia: sin algo que sobre no hay ninguna de las dos y solo un pago en contracargo se da por retirado.
ALTER TABLE "EntityDebtPayment" DROP CONSTRAINT "EntityDebtPayment_excess_check";
ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_excess_check" CHECK (
  ("excessRefundedAt" IS NULL OR "excessCents" > 0) AND ("excessCancelledAt" IS NULL OR "excessCents" > 0)
  AND ("excessCancelledAt" IS NULL OR "status" = 'CHARGEBACK')
);
