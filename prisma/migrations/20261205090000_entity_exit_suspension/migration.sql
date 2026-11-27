-- =============================================================================
-- KORUM · Sprint 5.10d · Baja de la entidad, suspensión por el Super-Admin y fin del encargo (N22)
--
-- 1. Email general de la entidad (condiciones para entidades §4.2 y §15.1): recibe los avisos de la baja y de una suspensión.
-- 2. Suspensión de una entidad o de una sola campaña (decisión 56, condiciones §15.2): motivo de la lista cerrada, hechos, si oculta la página (decisión 96) y
--    su levantamiento. No se borra nunca: se levanta una vez.
-- 3. Lo que se decide con el dinero de una campaña suspendida cerca de los 90 días (decisión 97): una fila por campaña y suspensión, que no se cambia.
-- 4. Baja de la entidad y cierre por KORUM (decisiones 55, 98 y 99; contrato de encargo §14): una abierta por entidad, con sus fases.
-- 3b. Liberación del Fondo de actividades de una entidad suspendida (decisión 100). Suspensiones, decisiones y bajas se borran a los 6 años (decisión 103).
-- 5. Tarea diaria `ENTITY_LIFECYCLE` y alerta `SUSPENDED_FUNDS_WINDOW`.
-- 6. Las aceptaciones de la entidad (sus condiciones y el contrato de encargo) se borran a los 6 años de su cierre (tabla de plazos §3.9).
-- =============================================================================

-- 5. Tarea y alerta nuevas ---------------------------------------------------------------------------------------------------------------------
ALTER TYPE "JobType" ADD VALUE 'ENTITY_LIFECYCLE';
ALTER TYPE "OpsAlertType" ADD VALUE 'SUSPENDED_FUNDS_WINDOW';
-- Una aportación mensual a una entidad que se va no tiene a quién aportar: se cancela al cerrar (y su tarjeta se borra con la purga semanal de siempre).
ALTER TYPE "PledgeStatusReason" ADD VALUE 'ENTITY_CLOSED';

-- 1. Email general de la entidad ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "Organization" ADD COLUMN "generalEmail" TEXT;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_general_email_check" CHECK (
  "generalEmail" IS NULL OR (char_length("generalEmail") BETWEEN 6 AND 254 AND "generalEmail" = lower("generalEmail") AND "generalEmail" LIKE '%_@_%._%')
);

-- 2. Suspensiones ------------------------------------------------------------------------------------------------------------------------------
CREATE TYPE "SuspensionReason" AS ENUM ('FRAUD', 'ILLEGAL_USE', 'ETHICS_HARMFUL_CONTENT', 'ETHICS_FOREIGN_PURPOSE', 'ETHICS_MISLEADING_MONEY', 'KYB_DOCUMENTS', 'SERIOUS_BREACH', 'OVERDUE_DEBT', 'PSP_OR_AUTHORITY');
CREATE TYPE "SuspensionFundsChoice" AS ENUM ('REFUND', 'RELEASE');

CREATE TABLE "OrganizationSuspension" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "initiativeId" INTEGER,
    "reason" "SuspensionReason" NOT NULL,
    "facts" TEXT NOT NULL,
    "hidesPublic" BOOLEAN NOT NULL,
    "correctionDeadline" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "liftedAt" TIMESTAMP(3),
    "liftedById" TEXT,
    "liftNote" TEXT,

    CONSTRAINT "OrganizationSuspension_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrganizationSuspension_facts_check" CHECK (char_length(btrim("facts")) BETWEEN 10 AND 2000),
    CONSTRAINT "OrganizationSuspension_lift_check" CHECK (("liftedAt" IS NULL) = ("liftedById" IS NULL) AND ("liftNote" IS NULL OR ("liftedAt" IS NOT NULL AND char_length("liftNote") <= 1000))),
    -- Decisión 96: la página se oculta y deja de admitir pagos solo si el motivo es fraude, algo ilegal, la ética o lo exige PAYCOMET o una autoridad.
    CONSTRAINT "OrganizationSuspension_hides_public_check" CHECK ("hidesPublic" = ("reason" IN ('FRAUD', 'ILLEGAL_USE', 'ETHICS_HARMFUL_CONTENT', 'ETHICS_FOREIGN_PURPOSE', 'ETHICS_MISLEADING_MONEY', 'PSP_OR_AUTHORITY')))
);

CREATE INDEX "OrganizationSuspension_organizationId_liftedAt_idx" ON "OrganizationSuspension"("organizationId", "liftedAt");
-- Una suspensión activa por alcance: la de toda la entidad y, aparte, una por campaña.
CREATE UNIQUE INDEX "OrganizationSuspension_active_entity_key" ON "OrganizationSuspension"("organizationId") WHERE "initiativeId" IS NULL AND "liftedAt" IS NULL;
CREATE UNIQUE INDEX "OrganizationSuspension_active_initiative_key" ON "OrganizationSuspension"("initiativeId") WHERE "initiativeId" IS NOT NULL AND "liftedAt" IS NULL;

ALTER TABLE "OrganizationSuspension" ADD CONSTRAINT "OrganizationSuspension_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OrganizationSuspension" ADD CONSTRAINT "OrganizationSuspension_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Una suspensión no se reescribe: lo único que cambia, una vez, es su levantamiento. Se borra solo con su plazo (decisión 103, tabla de plazos §3.9): 6 años desde que
-- se levantó o desde que se cerró su entidad.
CREATE OR REPLACE FUNCTION "suspension_retention_expired"(p_lifted_at TIMESTAMP(3), p_organization_id TEXT) RETURNS boolean AS $$
  SELECT (p_lifted_at IS NOT NULL AND p_lifted_at <= CURRENT_TIMESTAMP - INTERVAL '6 years')
      OR EXISTS (SELECT 1 FROM "Organization" o WHERE o."id" = p_organization_id AND o."archivedAt" IS NOT NULL AND o."archivedAt" <= CURRENT_TIMESTAMP - INTERVAL '6 years');
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION "organization_suspension_keep_history"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: las suspensiones no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF "suspension_retention_expired"(OLD."liftedAt", OLD."organizationId") THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'KORUM_IMMUTABLE: una suspensión no se borra antes de su plazo (se levanta)' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."liftedAt" IS NOT NULL OR NEW."liftedAt" IS NULL
     OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."initiativeId" IS DISTINCT FROM OLD."initiativeId"
     OR NEW."reason" IS DISTINCT FROM OLD."reason" OR NEW."facts" IS DISTINCT FROM OLD."facts" OR NEW."hidesPublic" IS DISTINCT FROM OLD."hidesPublic"
     OR NEW."correctionDeadline" IS DISTINCT FROM OLD."correctionDeadline" OR NEW."createdById" IS DISTINCT FROM OLD."createdById" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: una suspensión solo se levanta, una vez (OrganizationSuspension %)', OLD."id" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "OrganizationSuspension_keep_history"
  BEFORE UPDATE OR DELETE ON "OrganizationSuspension"
  FOR EACH ROW EXECUTE FUNCTION "organization_suspension_keep_history"();
CREATE TRIGGER "OrganizationSuspension_no_truncate"
  BEFORE TRUNCATE ON "OrganizationSuspension"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_suspension_keep_history"();

-- 3. Decisión sobre el dinero de una campaña suspendida ----------------------------------------------------------------------------------------
CREATE TABLE "SuspensionFundsDecision" (
    "id" SERIAL NOT NULL,
    "suspensionId" INTEGER NOT NULL,
    "initiativeId" INTEGER NOT NULL,
    "choice" "SuspensionFundsChoice" NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SuspensionFundsDecision_pkey" PRIMARY KEY ("id"),
    -- La plataforma sola (sin persona) solo devuelve: liberar el dinero de una campaña lo decide siempre el Super-Admin. En una venta de vales, devolver es
    -- cancelarla y lo ya gastado se liquida a la entidad, con sus firmas y a su cuenta verificada (decisión 69).
    CONSTRAINT "SuspensionFundsDecision_system_check" CHECK ("decidedById" IS NOT NULL OR "choice" = 'REFUND')
);

CREATE UNIQUE INDEX "SuspensionFundsDecision_suspensionId_initiativeId_key" ON "SuspensionFundsDecision"("suspensionId", "initiativeId");
ALTER TABLE "SuspensionFundsDecision" ADD CONSTRAINT "SuspensionFundsDecision_suspensionId_fkey" FOREIGN KEY ("suspensionId") REFERENCES "OrganizationSuspension"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SuspensionFundsDecision" ADD CONSTRAINT "SuspensionFundsDecision_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION "suspension_funds_decision_immutable"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM "OrganizationSuspension" s WHERE s."id" = OLD."suspensionId" AND "suspension_retention_expired"(s."liftedAt", s."organizationId")) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'KORUM_IMMUTABLE: lo decidido con el dinero de una suspensión no se cambia ni se borra antes de su plazo' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "SuspensionFundsDecision_immutable"
  BEFORE UPDATE OR DELETE ON "SuspensionFundsDecision"
  FOR EACH ROW EXECUTE FUNCTION "suspension_funds_decision_immutable"();
CREATE TRIGGER "SuspensionFundsDecision_no_truncate"
  BEFORE TRUNCATE ON "SuspensionFundsDecision"
  FOR EACH STATEMENT EXECUTE FUNCTION "suspension_funds_decision_immutable"();

-- 3b. El Fondo de actividades de una entidad suspendida (decisión 100): el Super-Admin deja que la entidad lo liquide, con sus firmas y solo a su cuenta verificada.
CREATE TABLE "SuspensionFundRelease" (
    "id" SERIAL NOT NULL,
    "suspensionId" INTEGER NOT NULL,
    "decidedById" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SuspensionFundRelease_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SuspensionFundRelease_suspensionId_key" ON "SuspensionFundRelease"("suspensionId");
ALTER TABLE "SuspensionFundRelease" ADD CONSTRAINT "SuspensionFundRelease_suspensionId_fkey" FOREIGN KEY ("suspensionId") REFERENCES "OrganizationSuspension"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "SuspensionFundRelease_immutable"
  BEFORE UPDATE OR DELETE ON "SuspensionFundRelease"
  FOR EACH ROW EXECUTE FUNCTION "suspension_funds_decision_immutable"();
CREATE TRIGGER "SuspensionFundRelease_no_truncate"
  BEFORE TRUNCATE ON "SuspensionFundRelease"
  FOR EACH STATEMENT EXECUTE FUNCTION "suspension_funds_decision_immutable"();

-- 4. Baja y cierre -----------------------------------------------------------------------------------------------------------------------------
CREATE TYPE "EntityExitOrigin" AS ENUM ('ENTITY', 'KORUM_CLOSURE');
CREATE TYPE "EntityExitStatus" AS ENUM ('NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW', 'CLOSED', 'CANCELLED');
CREATE TYPE "ClosureShortNotice" AS ENUM ('FRAUD', 'REPEATED_SERIOUS_BREACH', 'LAW_OR_AUTHORITY');

CREATE TABLE "OrganizationExit" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "origin" "EntityExitOrigin" NOT NULL,
    "status" "EntityExitStatus" NOT NULL,
    "requestedById" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closureReason" "SuspensionReason",
    "closureShortNotice" "ClosureShortNotice",
    "closureEffectiveAt" TIMESTAMP(3),
    "downloadStartsAt" TIMESTAMP(3),
    "downloadEndsAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,

    CONSTRAINT "OrganizationExit_pkey" PRIMARY KEY ("id"),
    -- Un cierre por KORUM lleva su motivo y la fecha en que termina el aviso; una baja de la entidad, ninguno de los dos.
    CONSTRAINT "OrganizationExit_origin_check" CHECK (
      ("origin" = 'KORUM_CLOSURE' AND "closureReason" IS NOT NULL AND "closureEffectiveAt" IS NOT NULL)
      OR ("origin" = 'ENTITY' AND "closureReason" IS NULL AND "closureShortNotice" IS NULL AND "closureEffectiveAt" IS NULL AND "status" <> 'NOTICE')
    ),
    CONSTRAINT "OrganizationExit_download_check" CHECK (("downloadStartsAt" IS NULL) = ("downloadEndsAt" IS NULL) AND ("downloadEndsAt" IS NULL OR "downloadEndsAt" > "downloadStartsAt")),
    CONSTRAINT "OrganizationExit_cancel_check" CHECK (("cancelledAt" IS NULL) = ("cancelledById" IS NULL) AND (("status" = 'CANCELLED') = ("cancelledAt" IS NOT NULL))),
    CONSTRAINT "OrganizationExit_closed_check" CHECK ((("status" = 'CLOSED') = ("closedAt" IS NOT NULL)) AND ("status" NOT IN ('DOWNLOAD_WINDOW', 'CLOSED') OR "downloadStartsAt" IS NOT NULL))
);

CREATE INDEX "OrganizationExit_status_idx" ON "OrganizationExit"("status");
CREATE INDEX "OrganizationExit_organizationId_status_idx" ON "OrganizationExit"("organizationId", "status");
-- Una abierta por entidad: una baja o un cierre a la vez.
CREATE UNIQUE INDEX "OrganizationExit_open_key" ON "OrganizationExit"("organizationId") WHERE "status" IN ('NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW');
ALTER TABLE "OrganizationExit" ADD CONSTRAINT "OrganizationExit_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Una baja avanza solo hacia delante: aviso → termina lo que estaba en marcha → 30 días → cerrada; o se anula antes de los 30 días. Se borra solo con su plazo
-- (decisión 103): 6 años desde que se cerró o se anuló.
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

CREATE TRIGGER "OrganizationExit_forward_only"
  BEFORE UPDATE OR DELETE ON "OrganizationExit"
  FOR EACH ROW EXECUTE FUNCTION "organization_exit_forward_only"();
CREATE TRIGGER "OrganizationExit_no_truncate"
  BEFORE TRUNCATE ON "OrganizationExit"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_exit_forward_only"();

-- 6. Aceptaciones de la entidad: además de las de un alta sin verificar, se borran las de una entidad cerrada hace más de 6 años (tabla de plazos §3.9).
CREATE OR REPLACE FUNCTION "legal_acceptance_delete_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'KORUM_IMMUTABLE: las aceptaciones de los textos legales no se vacían' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."source" IN ('alta', 'cuenta')
     AND OLD."userId" IS NOT NULL
     AND EXISTS (SELECT 1 FROM "User" u WHERE u."id" = OLD."userId" AND u."emailVerified" = false AND u."gdprAnonymizedAt" IS NULL) THEN
    RETURN OLD;
  END IF;
  IF OLD."organizationId" IS NOT NULL
     AND EXISTS (SELECT 1 FROM "Organization" o WHERE o."id" = OLD."organizationId" AND o."archivedAt" IS NOT NULL AND o."archivedAt" <= CURRENT_TIMESTAMP - INTERVAL '6 years') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'KORUM_IMMUTABLE: una aceptación de un texto legal solo se borra con el alta sin verificar a la que pertenece o 6 años después del cierre de su entidad (LegalAcceptance %)', OLD."id" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

-- `search_path` fijo en las funciones nuevas y en la redefinida (como en el Sprint 5.10b).
DO $$
DECLARE
  v_schema text := current_schema();
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['suspension_retention_expired(timestamp without time zone, text)', 'organization_suspension_keep_history()', 'suspension_funds_decision_immutable()', 'organization_exit_forward_only()', 'legal_acceptance_delete_guard()']
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, v_function, v_schema);
  END LOOP;
END
$$;
