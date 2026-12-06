-- Sprint 5.20c3b · Baja con deuda o con contracargos abiertos (N35, decisiones 197, 215 y 216).
--
-- 1 · Quien pide la baja con deuda o con contracargos abiertos marca una casilla que la reconoce: se guarda cuándo, y lo que la entidad debía y los contracargos
--     que tenía abiertos en ese momento (los calcula el servidor). Solo en una baja que pide la entidad; los tres o ninguno, y no cambian.
-- 2 · «Baja operativa»: cuando ya no queda nada en marcha pero la entidad aún debe algo o tiene contracargos abiertos, la tarea diaria lo anota una vez. La baja
--     espera, sin plazo máximo, a que quede a 0 € y sin contracargos abiertos (decisión 216); la fecha no cambia.
-- 3 · Una entidad ya cerrada no recibe deudas nuevas (decisión 217).

-- 1 y 2 -------------------------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "OrganizationExit" ADD COLUMN "debtAcknowledgedAt" TIMESTAMP(3);
ALTER TABLE "OrganizationExit" ADD COLUMN "acknowledgedDebtCents" INTEGER;
ALTER TABLE "OrganizationExit" ADD COLUMN "acknowledgedOpenCases" INTEGER;
ALTER TABLE "OrganizationExit" ADD COLUMN "operationalAt" TIMESTAMP(3);

ALTER TABLE "OrganizationExit" ADD CONSTRAINT "OrganizationExit_debt_ack_check" CHECK (
      (("debtAcknowledgedAt" IS NULL) = ("acknowledgedDebtCents" IS NULL))
  AND (("debtAcknowledgedAt" IS NULL) = ("acknowledgedOpenCases" IS NULL))
  AND ("debtAcknowledgedAt" IS NULL OR ("origin" = 'ENTITY' AND "acknowledgedDebtCents" >= 0 AND "acknowledgedOpenCases" >= 0 AND ("acknowledgedDebtCents" > 0 OR "acknowledgedOpenCases" > 0)))
);
-- La baja operativa solo existe mientras la baja está abierta o después (nunca en una anulada antes de llegar a ella sin haberla tenido).
ALTER TABLE "OrganizationExit" ADD CONSTRAINT "OrganizationExit_operational_check" CHECK ("operationalAt" IS NULL OR "status" IN ('WINDING_DOWN', 'DOWNLOAD_WINDOW', 'CLOSED', 'CANCELLED'));

-- La guarda de siempre, con las columnas nuevas: lo reconocido no cambia nunca y la baja operativa se anota una sola vez.
CREATE OR REPLACE FUNCTION "organization_exit_forward_only"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: las bajas no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF COALESCE(OLD."closedAt", OLD."cancelledAt") IS NOT NULL AND COALESCE(OLD."closedAt", OLD."cancelledAt") <= CURRENT_TIMESTAMP - INTERVAL '6 years' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'KORUM_IMMUTABLE: una baja no se borra antes de su plazo' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."origin" IS DISTINCT FROM OLD."origin" OR NEW."requestedById" IS DISTINCT FROM OLD."requestedById"
     OR NEW."requestedAt" IS DISTINCT FROM OLD."requestedAt" OR NEW."closureReason" IS DISTINCT FROM OLD."closureReason"
     OR NEW."closureShortNotice" IS DISTINCT FROM OLD."closureShortNotice" OR NEW."closureEffectiveAt" IS DISTINCT FROM OLD."closureEffectiveAt" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: quién pidió la baja, cuándo y por qué no se cambian (OrganizationExit %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."debtAcknowledgedAt" IS DISTINCT FROM OLD."debtAcknowledgedAt" OR NEW."acknowledgedDebtCents" IS DISTINCT FROM OLD."acknowledgedDebtCents"
     OR NEW."acknowledgedOpenCases" IS DISTINCT FROM OLD."acknowledgedOpenCases" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: lo que la entidad reconoció al pedir la baja no cambia (OrganizationExit %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."operationalAt" IS NOT NULL AND NEW."operationalAt" IS DISTINCT FROM OLD."operationalAt" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: la baja operativa se anota una vez (OrganizationExit %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."status" IN ('CLOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: una baja cerrada o anulada no cambia (OrganizationExit %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."downloadStartsAt" IS NOT NULL AND (NEW."downloadStartsAt" IS DISTINCT FROM OLD."downloadStartsAt" OR NEW."downloadEndsAt" IS DISTINCT FROM OLD."downloadEndsAt") THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: el plazo de descarga, una vez abierto, no cambia (OrganizationExit %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (
    NEW."status" = OLD."status"
    OR (OLD."status" = 'NOTICE' AND NEW."status" IN ('WINDING_DOWN', 'CANCELLED'))
    OR (OLD."status" = 'WINDING_DOWN' AND NEW."status" IN ('DOWNLOAD_WINDOW', 'CANCELLED'))
    OR (OLD."status" = 'DOWNLOAD_WINDOW' AND NEW."status" = 'CLOSED')
  ) THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: una baja no vuelve atrás (OrganizationExit %: % → %)', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3 · Una entidad ya cerrada no recibe deudas nuevas (decisión 217): su panel ya no existe y no podría pagarlas ni discutirlas. Un contracargo de algo suyo se
--     cierra como ganado o lo asume KORUM y, si hubo engaño, KORUM lo reclama fuera de la plataforma con la copia bloqueada. La aplicación ya no lo ofrece; la
--     base de datos tampoco lo deja. La fila de la entidad se bloquea como la bloquea el cierre de la tarea diaria antes de comprobar que no queda nada
--     pendiente, así que una deuda que nace a la vez o espera al cierre (y entonces lo ve) o el cierre espera a la deuda (y entonces la ve y no cierra). Con el
--     mismo bloqueo, y no uno compartido, porque la transacción que crea la deuda puede tocar después la fila de la entidad (al pagar una deuda o levantar una
--     suspensión): dos que la compartieran y quisieran tocarla se esperarían la una a la otra para siempre.
CREATE OR REPLACE FUNCTION "entity_debt_open_entity"() RETURNS trigger AS $$
DECLARE
  closed_at TIMESTAMP(3);
BEGIN
  SELECT "archivedAt" INTO closed_at FROM "Organization" WHERE "id" = NEW."organizationId" FOR NO KEY UPDATE;
  IF closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'KORUM_ENTITY_CLOSED: una entidad ya cerrada no recibe deudas nuevas (Organization %)', NEW."organizationId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "EntityDebt_open_entity" BEFORE INSERT ON "EntityDebt" FOR EACH ROW EXECUTE FUNCTION "entity_debt_open_entity"();

-- `search_path` fijo, con pg_temp al final, en la función redefinida y en la nueva (como desde el Sprint 5.10b): `CREATE OR REPLACE` lo pierde, y la nueva lee
-- otra tabla: no deben depender del de la conexión ni dejarse engañar por una tabla temporal con el mismo nombre.
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['organization_exit_forward_only()', 'entity_debt_open_entity()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
