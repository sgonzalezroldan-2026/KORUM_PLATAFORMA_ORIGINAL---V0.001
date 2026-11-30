-- Sprint 5.19a2 · Entrega automática de las campañas y del Fondo de actividades sin liquidar (decisiones 36 y 148).
--
-- Cinco días antes de que venza la ventana de 90 días de PAYCOMET del cobro más antiguo de una campaña conseguida que nadie ha liquidado, la plataforma entrega
-- todo su dinero, de una vez, a la cuenta verificada de la entidad; lo mismo con todo lo disponible del Fondo de actividades. Sale sin firmas, sin la casilla
-- del destino del dinero y sin que nadie la pida, y eso no se pide después: queda marcada como «entrega automática».
--
-- 1. La marca vive en la liquidación (`autoDeliveredAt`) y la base de datos la conoce: una liquidación de campaña solo se aprueba con la confirmación del
--    destino de quien la pidió **o** con esa marca; la marca solo se pone en el mismo cambio que la aprueba (nunca al crear la fila), no se toca después, y
--    solo vale si de verdad hay un cobro de la campaña (o de un comercio llevado a ella) con 85 días o más. Una entrega automática no lleva ni quién la
--    pidió ni su confirmación.
-- 2. La liquidación del Fondo exigía quién la pidió y el destino escrito: en una entrega automática no existen. Pasan a admitir vacío solo con la marca, que
--    nace con la fila (siempre esperando su aprobación, nunca ya aprobada) y no cambia.
-- La fecha de la marca la escribe la aplicación, así que la base **no se fía de ella**: no puede ser posterior a su propio reloj (con cinco minutos de margen
-- por si los relojes de la aplicación y de la base no van a la par). Sin eso, bastaría escribir una fecha futura para que un cobro de ayer pareciera tener
-- 85 días. Las columnas guardan la hora en UTC y el reloj de la base se lee también en UTC, sea cual sea la zona horaria de la conexión.
-- 3. Si algo impide la entrega (documentos sin verificar, suspensión, un plazo de devolución abierto…), no sale nada y la consola lo ve como alerta crítica.

ALTER TYPE "OpsAlertType" ADD VALUE 'AUTO_DELIVERY_BLOCKED';

-- 1 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EscrowPayout" ADD COLUMN "autoDeliveredAt" TIMESTAMP(3);

ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_auto_delivery_check"
  CHECK ("autoDeliveredAt" IS NULL OR ("requestedById" IS NULL AND "purposeConfirmedAt" IS NULL AND "destinationType" = 'ORGANIZATION'));

-- La misma guarda de la migración `20261217090000_payout_entity_only`, con la entrega automática: su marca entra en lo que no cambia después de aprobarse,
-- solo se pone al aprobar, y permite aprobar sin la confirmación del destino si hay un cobro con 85 días o más (90 de la ventana de PAYCOMET menos 5).
CREATE OR REPLACE FUNCTION "escrow_payout_keep_history"() RETURNS trigger AS $$
DECLARE
  probe "EscrowPayout";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una liquidación no se borra (EscrowPayout %).', OLD."id";
  END IF;
  -- Una escritura que no cambia nada es el bloqueo de la fila (firmar, aprobar): siempre se permite. Tampoco se impide volver a cifrar el IBAN y el
  -- CIF con la clave nueva (rotación), también en una liquidación ya hecha: su huella, que es lo firmado, no cambia.
  probe := NEW;
  probe."beneficiaryIbanEnc" := OLD."beneficiaryIbanEnc";
  probe."providerCifEnc" := OLD."providerCifEnc";
  probe."beneficiaryKeyVersion" := OLD."beneficiaryKeyVersion";
  IF ROW(probe.*) IS NOT DISTINCT FROM ROW(OLD.*) THEN
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR OLD."status" = 'EXECUTED'
     OR (OLD."destinationSplitId" IS NOT NULL AND NEW."destinationSplitId" IS DISTINCT FROM OLD."destinationSplitId") THEN
    RAISE EXCEPTION 'La liquidación % ya no se puede cambiar.', OLD."id";
  END IF;
  IF OLD."status" <> 'PENDING_DOUBLE_CHECK' AND (
       NEW."netPaidCents" IS DISTINCT FROM OLD."netPaidCents" OR NEW."korumFeeSettledCents" IS DISTINCT FROM OLD."korumFeeSettledCents"
    OR NEW."destinationType" IS DISTINCT FROM OLD."destinationType" OR NEW."beneficiaryName" IS DISTINCT FROM OLD."beneficiaryName"
    OR NEW."beneficiaryDigest" IS DISTINCT FROM OLD."beneficiaryDigest" OR NEW."beneficiaryIbanLast4" IS DISTINCT FROM OLD."beneficiaryIbanLast4"
    OR NEW."beneficiaryIbanBank" IS DISTINCT FROM OLD."beneficiaryIbanBank"
    OR NEW."providerInvoiceFileId" IS DISTINCT FROM OLD."providerInvoiceFileId" OR NEW."requestedById" IS DISTINCT FROM OLD."requestedById"
    OR NEW."purposeConfirmedAt" IS DISTINCT FROM OLD."purposeConfirmedAt" OR NEW."autoDeliveredAt" IS DISTINCT FROM OLD."autoDeliveredAt"
  ) THEN
    RAISE EXCEPTION 'Lo firmado de la liquidación % ya no se puede cambiar.', OLD."id";
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED')
    OR (OLD."status" = 'APPROVED' AND NEW."status" = 'PROCESSING')
    OR (OLD."status" = 'PROCESSING' AND NEW."status" IN ('FAILED', 'EXECUTED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" IN ('PROCESSING', 'EXECUTED'))
  ) THEN
    RAISE EXCEPTION 'La liquidación % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  -- La marca de la entrega automática solo se pone en el mismo cambio que la aprueba: ni antes (una liquidación que espera firmas no la lleva) ni se quita.
  IF NEW."autoDeliveredAt" IS DISTINCT FROM OLD."autoDeliveredAt"
     AND NOT (OLD."autoDeliveredAt" IS NULL AND OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED') THEN
    RAISE EXCEPTION 'La marca de entrega automática de la liquidación % solo se pone al aprobarla.', OLD."id";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."destinationType" <> 'ORGANIZATION' THEN
    RAISE EXCEPTION 'La liquidación % solo se aprueba hacia la cuenta de la entidad.', OLD."id";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."purposeConfirmedAt" IS NULL AND NEW."autoDeliveredAt" IS NULL THEN
    RAISE EXCEPTION 'La liquidación % no se aprueba sin la confirmación del destino del dinero.', OLD."id";
  END IF;
  -- La fecha de la entrega automática es la de su aprobación y no puede estar en el futuro: la base la contrasta con su propio reloj.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."autoDeliveredAt" IS NOT NULL AND (
       NEW."autoDeliveredAt" IS DISTINCT FROM NEW."approvedAt"
    OR NEW."autoDeliveredAt" > (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '5 minutes'
  ) THEN
    RAISE EXCEPTION 'La entrega automática de la liquidación % lleva una fecha que no es la de su aprobación o que aún no ha llegado.', OLD."id";
  END IF;
  -- Sin firmas solo sale el dinero cuando el plazo de PAYCOMET está a punto de vencer: tiene que haber un cobro de la campaña, o de un comercio llevado a
  -- ella, con 85 días o más en la fecha de la entrega. No cuenta el cobro de un comercio cuyo dinero ya salió entero de esta campaña.
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."autoDeliveredAt" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "Contribution" c
        WHERE c."status" = 'COMPLETED' AND c."createdAt" <= NEW."autoDeliveredAt" - INTERVAL '85 days'
          AND ((c."initiativeId" = NEW."initiativeId"
                AND NOT EXISTS (SELECT 1 FROM "Sponsor" s WHERE s."id" = c."sponsorId" AND s."reassignedCents" >= s."amountCents"))
               OR EXISTS (SELECT 1 FROM "SponsorAllocation" a WHERE a."contributionId" = c."id" AND a."initiativeId" = NEW."initiativeId" AND a."withdrawnAt" IS NULL))
  ) THEN
    RAISE EXCEPTION 'La liquidación % no admite la entrega automática: ningún cobro suyo ha llegado al día 85.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Al crear la fila tampoco se pone la marca: la guarda de arriba solo ve los cambios, y una liquidación creada ya con ella se la saltaría.
CREATE FUNCTION "escrow_payout_auto_delivery_on_insert"() RETURNS trigger AS $$
BEGIN
  IF NEW."autoDeliveredAt" IS NOT NULL THEN
    RAISE EXCEPTION 'La marca de entrega automática de una liquidación solo se pone al aprobarla, no al crearla.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EscrowPayout_auto_delivery_on_insert"
  BEFORE INSERT ON "EscrowPayout"
  FOR EACH ROW
  EXECUTE FUNCTION "escrow_payout_auto_delivery_on_insert"();

-- 2 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "ActivityFundPayout" ADD COLUMN "autoDeliveredAt" TIMESTAMP(3);
ALTER TABLE "ActivityFundPayout" ALTER COLUMN "purpose" DROP NOT NULL;
ALTER TABLE "ActivityFundPayout" ALTER COLUMN "requestedById" DROP NOT NULL;

-- O la pide una persona con su destino escrito, o es una entrega automática sin nada de eso: nunca una mezcla.
ALTER TABLE "ActivityFundPayout" ADD CONSTRAINT "ActivityFundPayout_auto_delivery_check"
  CHECK (("autoDeliveredAt" IS NULL) = ("purpose" IS NOT NULL) AND ("autoDeliveredAt" IS NULL) = ("requestedById" IS NOT NULL));

-- La misma guarda de la migración `20261117090000_activity_fund`, con la marca de la entrega automática entre lo que no cambia una vez creada la fila y
-- con la misma regla del día 85 al aprobarla, sobre los cobros de sus repartos.
CREATE OR REPLACE FUNCTION "activity_fund_payout_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Una liquidación del Fondo de actividades no se borra (ActivityFundPayout %).', OLD."id";
  END IF;
  -- Una escritura que no cambia nada es el bloqueo de la fila (firmar, aprobar): siempre se permite.
  IF ROW(NEW.*) IS NOT DISTINCT FROM ROW(OLD.*) THEN
    RETURN NEW;
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."amountCents" IS DISTINCT FROM OLD."amountCents" OR NEW."purpose" IS DISTINCT FROM OLD."purpose"
     OR NEW."requestedById" IS DISTINCT FROM OLD."requestedById" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."autoDeliveredAt" IS DISTINCT FROM OLD."autoDeliveredAt"
     OR OLD."status" IN ('EXECUTED', 'CANCELLED')
     OR (OLD."destinationSplitId" IS NOT NULL AND NEW."destinationSplitId" IS DISTINCT FROM OLD."destinationSplitId") THEN
    RAISE EXCEPTION 'La liquidación del Fondo % ya no se puede cambiar.', OLD."id";
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" IN ('APPROVED', 'CANCELLED'))
    OR (OLD."status" = 'APPROVED' AND NEW."status" = 'PROCESSING')
    OR (OLD."status" = 'PROCESSING' AND NEW."status" IN ('FAILED', 'EXECUTED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" IN ('PROCESSING', 'EXECUTED'))
  ) THEN
    RAISE EXCEPTION 'La liquidación del Fondo % no puede pasar de % a %.', OLD."id", OLD."status", NEW."status";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."autoDeliveredAt" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "ActivityFundSplit" s JOIN "Contribution" c ON c."id" = s."contributionId"
        WHERE s."payoutId" = NEW."id" AND c."status" = 'COMPLETED' AND c."createdAt" <= NEW."autoDeliveredAt" - INTERVAL '85 days'
  ) THEN
    RAISE EXCEPTION 'La liquidación del Fondo % no admite la entrega automática: ningún cobro suyo ha llegado al día 85.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Una entrega automática del Fondo nace con su marca, y la guarda de arriba solo ve los cambios: al crearla tiene que estar esperando su aprobación (nunca
-- ya aprobada, enviada ni con cuenta destino) y su fecha no puede estar en el futuro. Con eso, la regla del día 85 de su aprobación se mide de verdad.
CREATE FUNCTION "activity_fund_payout_auto_delivery_on_insert"() RETURNS trigger AS $$
BEGIN
  IF NEW."autoDeliveredAt" IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW."status" <> 'PENDING_DOUBLE_CHECK' OR NEW."approvedAt" IS NOT NULL OR NEW."executedAt" IS NOT NULL OR NEW."destinationSplitId" IS NOT NULL THEN
    RAISE EXCEPTION 'Una entrega automática del Fondo nace esperando su aprobación, no ya aprobada ni enviada.';
  END IF;
  IF NEW."autoDeliveredAt" > (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'La fecha de una entrega automática del Fondo no puede estar en el futuro.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ActivityFundPayout_auto_delivery_on_insert"
  BEFORE INSERT ON "ActivityFundPayout"
  FOR EACH ROW
  EXECUTE FUNCTION "activity_fund_payout_auto_delivery_on_insert"();

-- `search_path` fijo, con pg_temp al final, en las dos funciones redefinidas y en las dos nuevas (como desde el Sprint 5.10b): leen otras tablas y no deben depender del de la
-- conexión, ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['escrow_payout_keep_history()', 'activity_fund_payout_keep_history()', 'escrow_payout_auto_delivery_on_insert()', 'activity_fund_payout_auto_delivery_on_insert()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
