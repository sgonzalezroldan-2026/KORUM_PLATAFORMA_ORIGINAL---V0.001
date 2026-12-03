-- Sprint 5.20a3 · Coste de devoluciones y contracargos, aviso por porcentaje y conciliación de las devoluciones pendientes (N26, N39; decisiones 72 y 175 a 178).
--
-- 1. Lo que PAYCOMET cobre por cada devolución se asienta como coste de KORUM (`REFUND_FEES_EXPENSE`, asiento `REFUND_FEE`) con el importe del motor de reglas,
--    0 € por defecto hasta que PAYCOMET diga su tarifa (pregunta 5). Mismo funcionamiento que la tasa por contracargo (decisión 157).
-- 2. Cada devolución entera guarda su motivo (`Contribution.refundCause`): el aviso de riesgo por entidad cuenta solo las que provoca la entidad o quien compra
--    (decisión 177). Las aprobadas antes de este sprint quedan sin motivo y no cuentan.
-- 3. Umbrales del aviso de riesgo en el motor de reglas: contracargos desde el 1 % de los cobros de 90 días y al menos 2; devoluciones provocadas desde el 10 % y
--    al menos 5 (decisiones 176 a 178). No son tarifas: no avisan a nadie ni mueven «vigentes desde».
-- 4. Alertas nuevas: un aviso de PAYCOMET de devolución o contracargo que lleva más de un día sin asentarse (N39) y el aviso de riesgo de una entidad (R-35).

ALTER TYPE "LedgerAccount" ADD VALUE 'REFUND_FEES_EXPENSE';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'REFUND_FEE';
ALTER TYPE "OpsAlertType" ADD VALUE 'PAYMENT_NOTICE_STUCK';
ALTER TYPE "OpsAlertType" ADD VALUE 'ENTITY_RISK_RATE';

CREATE TYPE "RefundCause" AS ENUM (
  'CAMPAIGN_FAILED',
  'RESIZE_VOTE',
  'LATE_CHARGE',
  'EVENT_CANCELLED',
  'EVENT_RESCHEDULED',
  'VOUCHER_SALE_CANCELLED',
  'VOUCHER_WITHDRAWAL',
  'SPONSOR_REJECTED',
  'SPONSOR_DUPLICATE',
  'PAYMENT_PROVIDER',
  'KORUM_SUSPENSION'
);

ALTER TABLE "Contribution" ADD COLUMN "refundCause" "RefundCause";
-- Solo lleva motivo un cobro cuya devolución entera se aprobó (o se hizo, o lo alcanzó después un contracargo con la devolución pendiente).
ALTER TABLE "Contribution" ADD CONSTRAINT "Contribution_refund_cause_check" CHECK ("refundCause" IS NULL OR "status" IN ('REFUND_PENDING', 'REFUNDED', 'CHARGEBACK'));

-- Una devolución parcial que provoca KORUM (la gestión de Mi Hucha al apagarla, los vales de una venta cancelada por una suspensión) no cuenta en el aviso de riesgo.
ALTER TABLE "PartialRefund" ADD COLUMN "causedByKorum" BOOLEAN NOT NULL DEFAULT false;
-- Quién la provocó se decide al aprobarla y no se reescribe después.
CREATE OR REPLACE FUNCTION "partial_refund_cause_locked"() RETURNS trigger AS $$
BEGIN
  IF NEW."causedByKorum" IS DISTINCT FROM OLD."causedByKorum" THEN
    RAISE EXCEPTION 'Quién provocó una devolución parcial no se reescribe (PartialRefund %).', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "PartialRefund_cause_locked"
  BEFORE UPDATE ON "PartialRefund"
  FOR EACH ROW
  EXECUTE FUNCTION "partial_refund_cause_locked"();
-- El motivo con el que se cerró una iniciativa lo lee cada devolución de MASS_REFUND: sin recorrer la auditoría entera.
CREATE INDEX "AuditLog_targetType_targetId_action_idx" ON "AuditLog"("targetType", "targetId", "action");

ALTER TABLE "GlobalConfig" ADD COLUMN "refundFeeCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GlobalConfig" ADD COLUMN "chargebackAlertBps" INTEGER NOT NULL DEFAULT 100;
ALTER TABLE "GlobalConfig" ADD COLUMN "chargebackAlertMin" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "GlobalConfig" ADD COLUMN "refundAlertBps" INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE "GlobalConfig" ADD COLUMN "refundAlertMin" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_refund_fee_check" CHECK ("refundFeeCents" BETWEEN 0 AND 100000);
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_risk_alert_check" CHECK (
  "chargebackAlertBps" BETWEEN 1 AND 10000 AND "refundAlertBps" BETWEEN 1 AND 10000 AND "chargebackAlertMin" BETWEEN 1 AND 1000 AND "refundAlertMin" BETWEEN 1 AND 1000
);
