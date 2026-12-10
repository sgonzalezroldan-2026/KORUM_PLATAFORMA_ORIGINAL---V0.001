-- Sprint 5.20c4 · La factura de un servicio emitida fuera de la plataforma (revisión extra repetida del sprint).
--
-- Cuando el reintento no puede emitir la factura del pago de un servicio (o su rectificativa tras un contracargo) porque el NIF de la entidad no vale o el
-- emisor cambió, el Super-Admin la emite fuera y cierra su alerta con una nota. La marca se guarda en el propio pago (`invoiceOutsideAt`), no solo en la
-- alerta, que se borra a los 12 meses de cerrarse (tabla de plazos §3.10): así el panel y un contracargo posterior siguen diciendo que se emitió fuera y que
-- fuera se anula. Solo un pago de un servicio la lleva y, una vez puesta, no se quita ni se cambia.

ALTER TABLE "EntityDebtPayment" ADD COLUMN "invoiceOutsideAt" TIMESTAMP(3);

ALTER TABLE "EntityDebtPayment" ADD CONSTRAINT "EntityDebtPayment_invoice_outside_check" CHECK ("invoiceOutsideAt" IS NULL OR "purpose" = 'SERVICE');

CREATE OR REPLACE FUNCTION "entity_debt_payment_invoice_outside_guard"() RETURNS trigger AS $$
BEGIN
  IF OLD."invoiceOutsideAt" IS NOT NULL AND NEW."invoiceOutsideAt" IS DISTINCT FROM OLD."invoiceOutsideAt" THEN
    RAISE EXCEPTION 'La factura del pago % ya se dio por emitida fuera de la plataforma: no se cambia.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebtPayment_invoice_outside_guard" BEFORE UPDATE ON "EntityDebtPayment" FOR EACH ROW EXECUTE FUNCTION "entity_debt_payment_invoice_outside_guard"();
