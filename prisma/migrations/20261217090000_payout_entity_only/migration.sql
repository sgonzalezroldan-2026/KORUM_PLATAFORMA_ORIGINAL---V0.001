-- Sprint 5.19 · Liquidación solo a la cuenta de la entidad, justificante opcional y compromisos de destino (decisiones 36, 148 a 150).
--
-- 1. El pago directo al proveedor queda aplazado (decisión 36): ninguna liquidación se aprueba ya hacia otro destino que la cuenta verificada de la entidad, y
--    ninguna sin que quien la pide haya confirmado el destino del dinero (decisión 149). Las liquidaciones que esperaban firmas al desplegar no llevan esa
--    confirmación (y algunas, solo con el simulador, iban a un proveedor): **se piden de nuevo** desde el panel, que lo dice en cada una. Aquí se anulan sus
--    enlaces de firma abiertos; no se les cambia nada más. Una ya aprobada hacia un proveedor y sin terminar de enviar no tendría salida: solo pudo existir con
--    el simulador y la migración no sigue si encuentra alguna.
-- 2. Quien pide una liquidación confirma que el dinero se destina a lo que describe la campaña (decisión 149): la fecha queda en la liquidación y, como el
--    resto de lo firmado, no cambia después de aprobarse. Sin ella no se aprueba.
-- 3. Quien publica una campaña, un evento o una venta de vales se compromete a destinar lo recaudado a lo que describe (decisión 150): queda guardado con lo
--    aceptado al publicar (`TariffAcceptance`), que no se retoca.

-- 1 ---------------------------------------------------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "EscrowPayout" WHERE "destinationType" = 'PROVIDER' AND "status" IN ('APPROVED', 'PROCESSING', 'FAILED')) THEN
    RAISE EXCEPTION 'Hay liquidaciones hacia un proveedor aprobadas y sin terminar de enviar (solo posibles con el simulador): terminad su envío o reiniciad la base de demostración antes de aplicar esta migración.';
  END IF;
END
$$;

UPDATE "DoubleCheckChallenge" AS challenge
   SET "revokedAt" = CURRENT_TIMESTAMP
  FROM "EscrowPayout" AS payout
 WHERE challenge."payoutId" = payout."id"
   AND payout."status" = 'PENDING_DOUBLE_CHECK'
   AND challenge."consumedAt" IS NULL AND challenge."revokedAt" IS NULL;

-- 2 ---------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "EscrowPayout" ADD COLUMN "purposeConfirmedAt" TIMESTAMP(3);

-- La misma guarda de la migración `20261118090000_campaign_payout`, con dos reglas más: la confirmación del destino tampoco cambia después de aprobarse, y una
-- liquidación solo se aprueba hacia la cuenta de la entidad y con esa confirmación. (La entrega automática del Sprint 5.19a2, que sale sin ella, traerá su
-- propia marca y redefinirá esta regla.)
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
    OR NEW."purposeConfirmedAt" IS DISTINCT FROM OLD."purposeConfirmedAt"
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
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."destinationType" <> 'ORGANIZATION' THEN
    RAISE EXCEPTION 'La liquidación % solo se aprueba hacia la cuenta de la entidad.', OLD."id";
  END IF;
  IF OLD."status" = 'PENDING_DOUBLE_CHECK' AND NEW."status" = 'APPROVED' AND NEW."purposeConfirmedAt" IS NULL THEN
    RAISE EXCEPTION 'La liquidación % no se aprueba sin la confirmación del destino del dinero.', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3 ---------------------------------------------------------------------------------------------------------------------------------------------------
-- Las aceptaciones anteriores a este sprint quedan en `false`. Las de una campaña al 0 % enviada a revisión (`REVIEW`) sí llevaban su compromiso de destinar
-- lo recaudado a lo declarado, que es el mismo: como lo aceptado no se retoca, se reconoce al leerlas (`purposeCommittedIn`), no aquí.
ALTER TABLE "TariffAcceptance" ADD COLUMN "purposeCommitment" BOOLEAN NOT NULL DEFAULT false;

-- La misma guarda de la migración `20261215090000_tariff_acceptance`, con el compromiso entre lo que no se retoca.
CREATE OR REPLACE FUNCTION "tariff_acceptance_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: las condiciones aceptadas no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF CURRENT_TIMESTAMP >= date_trunc('year', OLD."acceptedAt") + INTERVAL '7 years' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'KORUM_IMMUTABLE: unas condiciones aceptadas no se borran antes de su plazo' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."publishedAt" IS NOT NULL OR NEW."publishedAt" IS NULL
     OR NEW."id" IS DISTINCT FROM OLD."id" OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."purpose" IS DISTINCT FROM OLD."purpose" OR NEW."reviewId" IS DISTINCT FROM OLD."reviewId"
     OR NEW."acceptedById" IS DISTINCT FROM OLD."acceptedById" OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt"
     OR NEW."termsJson" IS DISTINCT FROM OLD."termsJson" OR NEW."fingerprint" IS DISTINCT FROM OLD."fingerprint"
     OR NEW."goalCents" IS DISTINCT FROM OLD."goalCents" OR NEW."commissionCents" IS DISTINCT FROM OLD."commissionCents"
     OR NEW."maintFeeCents" IS DISTINCT FROM OLD."maintFeeCents" OR NEW."gatewayCents" IS DISTINCT FROM OLD."gatewayCents"
     OR NEW."totalRetainedCents" IS DISTINCT FROM OLD."totalRetainedCents" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."purposeCommitment" IS DISTINCT FROM OLD."purposeCommitment" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: unas condiciones aceptadas solo se marcan como aplicadas, una vez (TariffAcceptance %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- `search_path` fijo, con pg_temp al final, en las funciones redefinidas y en la de los repartos, que venía sin él desde el Sprint 4.4a (como desde el
-- Sprint 5.10b): no dependen del de la conexión, y una tabla temporal llamada como la de las liquidaciones no las engaña.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['escrow_payout_keep_history()', 'escrow_payout_split_keep_history()', 'tariff_acceptance_keep_history()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
