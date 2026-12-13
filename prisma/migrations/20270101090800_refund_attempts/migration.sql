-- Sprint 5.11b (P18 (7), QA-PAY16): cuántas veces se ha pedido a PAYCOMET cada devolución.
--
-- Un aviso de devolución fallida (`REFUND_FAILED`) libera la reserva de la devolución para poder pedirla otra vez. Si ya hubo un intento anterior, el aviso
-- puede ser de ese intento (llega tarde, o el reloj de PAYCOMET va por delante del de KORUM) y soltar la petición que está en curso, que podría hacerse igual:
-- se devolvería dos veces. Por eso el aviso solo libera la reserva del primer intento; en un reintento la reserva se queda y la resuelve una persona
-- (alerta `REFUND_STUCK`). Cada reserva suma uno a su contador en la misma escritura que la pone.

ALTER TABLE "Contribution" ADD COLUMN "refundAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Contribution" ADD CONSTRAINT "Contribution_refund_attempts_check" CHECK ("refundAttempts" >= 0);

ALTER TABLE "EntityDebtPayment" ADD COLUMN "refundAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_refund_attempts_check" CHECK ("refundAttempts" >= 0);

ALTER TABLE "PartialRefund" ADD COLUMN "sendAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PartialRefund" ADD CONSTRAINT "PartialRefund_send_attempts_check" CHECK ("sendAttempts" >= 0);

-- Una devolución ya reservada al aplicar la migración cuenta como un intento: si su aviso de fallo llega después, la libera como hasta ahora.
UPDATE "Contribution" SET "refundAttempts" = 1 WHERE "refundSendingAt" IS NOT NULL;
UPDATE "EntityDebtPayment" SET "refundAttempts" = 1 WHERE "refundSendingAt" IS NOT NULL;
UPDATE "PartialRefund" SET "sendAttempts" = 1 WHERE "sendingAt" IS NOT NULL;
