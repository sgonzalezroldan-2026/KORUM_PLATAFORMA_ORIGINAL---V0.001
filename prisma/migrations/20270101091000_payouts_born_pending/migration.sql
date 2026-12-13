-- Sprint 5.11c (P18 (10) (a)) · Toda liquidación nace esperando firmas.
--
-- Las guardas de `EscrowPayout` y `ActivityFundPayout` (`*_keep_history`) solo miran los cambios: aprobar exige la confirmación del destino o la marca de
-- una salida sin firmas (entrega automática, cierre por el cargo o por la deuda), y cada estado solo pasa al siguiente; las firmas las comprueba la
-- aplicación con su huella (`signatureHash`), no la base. Pero quien escribiera en la
-- base por fuera de la aplicación podía **crear** la liquidación ya aprobada, enviándose o enviada, y saltarse todo eso. La aplicación nunca lo hace: la crea
-- esperando firmas y la aprueba después, también en la entrega automática y en los dos cierres sin dinero, que ya llevan su marca desde el alta.
--
-- Al crearla, por tanto: estado `PENDING_DOUBLE_CHECK`, sin fecha de aprobación ni de envío, sin cuenta destino de PAYCOMET ni referencia de transferencia, y
-- (la de campaña) hacia la cuenta de la entidad: desde el Sprint 5.19 no nace ninguna hacia un proveedor (decisión 36). Las liquidaciones antiguas que ya
-- existían no cambian. Se amplían las dos funciones que ya vigilaban el alta (la marca de la entrega automática) en lugar de añadir otras.

CREATE OR REPLACE FUNCTION "escrow_payout_auto_delivery_on_insert"() RETURNS trigger AS $$
BEGIN
  IF NEW."status" <> 'PENDING_DOUBLE_CHECK' OR NEW."approvedAt" IS NOT NULL OR NEW."executedAt" IS NOT NULL
     OR NEW."destinationSplitId" IS NOT NULL OR NEW."paycometTransferId" IS NOT NULL THEN
    RAISE EXCEPTION 'Una liquidación nace esperando firmas: no se crea ya aprobada, enviándose ni enviada.';
  END IF;
  IF NEW."destinationType" <> 'ORGANIZATION' THEN
    RAISE EXCEPTION 'Una liquidación nueva solo va a la cuenta de la entidad.';
  END IF;
  -- Al crear la fila tampoco se pone la marca: la guarda de los cambios solo la admite en el que la aprueba.
  IF NEW."autoDeliveredAt" IS NOT NULL THEN
    RAISE EXCEPTION 'La marca de entrega automática de una liquidación solo se pone al aprobarla, no al crearla.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "activity_fund_payout_auto_delivery_on_insert"() RETURNS trigger AS $$
BEGIN
  IF NEW."status" <> 'PENDING_DOUBLE_CHECK' OR NEW."approvedAt" IS NOT NULL OR NEW."executedAt" IS NOT NULL OR NEW."destinationSplitId" IS NOT NULL
     OR NEW."cancelledAt" IS NOT NULL OR NEW."cancelReason" IS NOT NULL THEN
    RAISE EXCEPTION 'Una liquidación del Fondo nace esperando su aprobación: no se crea ya aprobada, enviándose, enviada ni anulada.';
  END IF;
  -- Una entrega automática del Fondo nace con su marca (la que la distingue de una pedida por una persona), pero su fecha no puede estar en el futuro: así la
  -- regla del día 85 de su aprobación se mide de verdad.
  IF NEW."autoDeliveredAt" IS NOT NULL AND NEW."autoDeliveredAt" > (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'La fecha de una entrega automática del Fondo no puede estar en el futuro.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b): CREATE OR REPLACE sin `SET` lo quita, así que se vuelve a fijar.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['escrow_payout_auto_delivery_on_insert()', 'activity_fund_payout_auto_delivery_on_insert()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
