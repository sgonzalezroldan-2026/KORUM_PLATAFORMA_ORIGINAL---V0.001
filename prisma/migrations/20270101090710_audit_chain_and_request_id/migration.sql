-- Sprint 5.11a · Endurecimiento (P18): identificador de la petición y cadena de huellas de la auditoría.
--
-- `requestId`: el identificador de la petición que escribió la fila (el mismo que llevan Sentry y el registro del servidor). Nace con la fila y no cambia.
-- `chainSeq`, `chainHash`, `personDigest`, `networkDigest` y `sealedAt`: el sellado de la conciliación diaria (`src/services/audit/audit-chain.service.ts`)
-- numera cada fila y guarda su huella HMAC, que encadena la de la fila anterior. Una fila nace sin sellar y solo se sella una vez; después nada de eso cambia,
-- salvo las sales de las huellas de lo personal (`personNonce`, `networkNonce`), que se borran a la vez que el dato al vencer su plazo: así la huella que queda
-- ya no permite volver a unir la fila con la cuenta, la IP o el navegador.
-- Las filas que ya existen se sellan en las primeras ejecuciones de la conciliación, de la más antigua a la más nueva.

ALTER TABLE "AuditLog"
  ADD COLUMN "requestId" VARCHAR(32),
  ADD COLUMN "chainSeq" INTEGER,
  ADD COLUMN "chainHash" VARCHAR(64),
  ADD COLUMN "personDigest" VARCHAR(64),
  ADD COLUMN "networkDigest" VARCHAR(64),
  ADD COLUMN "personNonce" VARCHAR(32),
  ADD COLUMN "networkNonce" VARCHAR(32),
  ADD COLUMN "sealedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "AuditLog_chainSeq_key" ON "AuditLog"("chainSeq");
CREATE INDEX "AuditLog_requestId_idx" ON "AuditLog"("requestId");
-- Las filas por sellar se buscan en cada ejecución: un índice parcial las encuentra sin recorrer la tabla.
CREATE INDEX "AuditLog_unsealed_idx" ON "AuditLog"("id") WHERE "chainSeq" IS NULL;

-- Una fila nace sin sellar: nadie puede darla de alta ya numerada (ocuparía el número siguiente y pararía el sellado).
CREATE OR REPLACE FUNCTION korum_audit_log_insert_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."chainSeq" IS NOT NULL OR NEW."chainHash" IS NOT NULL OR NEW."personDigest" IS NOT NULL OR NEW."networkDigest" IS NOT NULL
     OR NEW."personNonce" IS NOT NULL OR NEW."networkNonce" IS NOT NULL OR NEW."sealedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'KORUM_AUDIT_CHAIN: una fila de la auditoría nace sin sellar; la sella la conciliación diaria'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- Una fecha infinita o fuera del calendario no se puede leer desde la aplicación: haría fallar el sellado y la comprobación de la cadena.
  IF NOT isfinite(NEW."occurredAt") OR NEW."occurredAt" >= TIMESTAMP '10000-01-01' THEN
    RAISE EXCEPTION 'KORUM_AUDIT_CHAIN: la fecha de una anotación de la auditoría debe ser una fecha real'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER "AuditLog_insert_guard"
  BEFORE INSERT ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION korum_audit_log_insert_guard();

-- La guarda de siempre (solo altas y quitar lo personal al vencer su plazo), más: el identificador de la petición no cambia nunca, y el sello se pone una sola
-- vez, entero y sin tocar nada más de la fila; después, el sello tampoco cambia (ni al quitar lo personal).
CREATE OR REPLACE FUNCTION korum_audit_log_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  -- Claves de `metadataJson` que guardan el identificador de una cuenta (`src/core/privacy/retention-unlink.ts`, `AUDIT_PERSON_KEYS`).
  v_person_keys text[] := ARRAY['by', 'signerUserId', 'removedCosignerUserId', 'triggeredByUserId', 'outgoingUserId'];
  -- ¿Quita a la persona? Solo se admite en anotaciones de más de 12 meses: ningún plazo de la tabla desvincula antes (auditoría de seguridad del 5.10b).
  v_unlinks boolean;
  v_chain_same boolean;
  v_seals boolean;
  v_nonces_ok boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_unlinks := NEW."actorUserId" IS DISTINCT FROM OLD."actorUserId" OR NEW."targetId" IS DISTINCT FROM OLD."targetId" OR NEW."metadataJson" IS DISTINCT FROM OLD."metadataJson";
    v_chain_same := NEW."chainSeq" IS NOT DISTINCT FROM OLD."chainSeq"
      AND NEW."chainHash" IS NOT DISTINCT FROM OLD."chainHash"
      AND NEW."personDigest" IS NOT DISTINCT FROM OLD."personDigest"
      AND NEW."networkDigest" IS NOT DISTINCT FROM OLD."networkDigest"
      AND NEW."sealedAt" IS NOT DISTINCT FROM OLD."sealedAt";
    -- Sellar: de nada a todo, una sola vez, con huellas y sales bien formadas y sin cambiar ningún otro campo de la fila.
    v_seals := OLD."chainSeq" IS NULL AND OLD."chainHash" IS NULL AND OLD."personDigest" IS NULL AND OLD."networkDigest" IS NULL AND OLD."sealedAt" IS NULL
      AND OLD."personNonce" IS NULL AND OLD."networkNonce" IS NULL
      AND NEW."chainSeq" IS NOT NULL AND NEW."chainSeq" > 0
      -- Por encima del último eslabón y como mucho un millón por delante (los números de unas filas borradas al final no se reutilizan, pero nunca son tantos).
      AND NEW."chainSeq" > COALESCE((SELECT max("chainSeq") FROM "AuditLog"), 0)
      AND NEW."chainSeq" <= COALESCE((SELECT max("chainSeq") FROM "AuditLog"), 0) + 1000000
      AND NEW."chainHash" ~ '^[0-9a-f]{64}$'
      AND NEW."personDigest" ~ '^[0-9a-f]{64}$'
      AND NEW."networkDigest" ~ '^[0-9a-f]{64}$'
      AND NEW."personNonce" ~ '^[0-9a-f]{32}$'
      AND NEW."networkNonce" ~ '^[0-9a-f]{32}$'
      AND NEW."sealedAt" IS NOT NULL
      AND NOT v_unlinks
      AND NEW."ipHash" IS NOT DISTINCT FROM OLD."ipHash" AND NEW."userAgent" IS NOT DISTINCT FROM OLD."userAgent";
    -- Las sales, fuera del sellado: iguales, o borradas a la vez que su dato (la de la persona al desvincularla, con 12 meses; la de la red al vaciar la IP y el
    -- navegador). Nunca se cambian por otras.
    v_nonces_ok := v_seals OR (
      (NEW."personNonce" IS NOT DISTINCT FROM OLD."personNonce" OR (NEW."personNonce" IS NULL AND OLD."occurredAt" < now() - interval '365 days'))
      AND (NEW."networkNonce" IS NOT DISTINCT FROM OLD."networkNonce"
           OR (NEW."networkNonce" IS NULL AND NEW."ipHash" IS NULL AND NEW."userAgent" IS NULL AND OLD."occurredAt" < now() - interval '364 days')));

    IF NEW."requestId" IS NOT DISTINCT FROM OLD."requestId"
       AND (v_chain_same OR v_seals)
       AND v_nonces_ok
       AND (NOT v_unlinks OR OLD."occurredAt" < now() - interval '365 days')
       AND NEW."id" = OLD."id"
       AND NEW."occurredAt" = OLD."occurredAt"
       AND NEW."actorType" = OLD."actorType"
       AND NEW."organizationId" IS NOT DISTINCT FROM OLD."organizationId"
       AND NEW."action" = OLD."action"
       AND NEW."targetType" = OLD."targetType"
       -- IP y navegador: o siguen igual, o se vacían los dos a la vez, con 12 meses (Sprint 5.11a: antes no se miraba la antigüedad; un día de margen por si
       -- el reloj de la aplicación, que elige las filas de la purga, va algo por delante del de la base).
       AND ((NEW."ipHash" IS NOT DISTINCT FROM OLD."ipHash" AND NEW."userAgent" IS NOT DISTINCT FROM OLD."userAgent")
            OR (NEW."ipHash" IS NULL AND NEW."userAgent" IS NULL AND OLD."occurredAt" < now() - interval '364 days'))
       -- Quién actuó: igual o vacío.
       AND (NEW."actorUserId" IS NOT DISTINCT FROM OLD."actorUserId" OR NEW."actorUserId" IS NULL)
       -- A qué se refiere: igual, o «desvinculado» si era una cuenta.
       AND (NEW."targetId" = OLD."targetId" OR (OLD."targetType" = 'User' AND NEW."targetId" = 'desvinculado'))
       -- Los detalles: iguales, o sin las claves que guardan cuentas.
       AND (NEW."metadataJson" IS NOT DISTINCT FROM OLD."metadataJson"
            OR (jsonb_typeof(OLD."metadataJson") = 'object' AND NEW."metadataJson" = (OLD."metadataJson" - v_person_keys)))
    THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'KORUM_IMMUTABLE: % no está permitido en "%"; la auditoría solo admite altas, su sello una vez y quitar lo personal (IP, navegador y cuentas) al vencer su plazo', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- `search_path` explícito, como el resto de las guardas (endurecimiento del Sprint 1.3).
DO $$
DECLARE
  v_schema   text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['korum_audit_log_guard()', 'korum_audit_log_insert_guard()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
