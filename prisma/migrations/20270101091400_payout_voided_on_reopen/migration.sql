-- Sprint 5.24b (N114 (2)): la liquidación de una campaña que espera firmas queda anulada cuando la campaña vuelve a recaudar (un contracargo la deja por
-- debajo de su meta, se aplaza un evento…). No se cancela (es una por campaña y, al conseguir la meta otra vez, la entidad la pide de nuevo en la misma fila):
-- se le quita la confirmación del destino (sin ella la base no deja aprobarla), se anota cuándo, y sus enlaces de firma abiertos dejan de valer.
ALTER TABLE "EscrowPayout" ADD COLUMN "voidedByReopenAt" TIMESTAMP(3);

-- Una anulada de este modo solo sigue esperando firmas (o la anula del todo la devolución o la cancelación posterior de su campaña): al volver a pedirla, o al
-- entregarla la plataforma, la marca se quita antes de aprobarla.
ALTER TABLE "EscrowPayout" ADD CONSTRAINT "EscrowPayout_voided_check"
  CHECK ("voidedByReopenAt" IS NULL OR "status" IN ('PENDING_DOUBLE_CHECK', 'CANCELLED'));

-- Las que ya estaban así antes de esta migración (la campaña volvió a recaudar con su liquidación sin firmar): se anulan igual.
UPDATE "EscrowPayout" p SET "voidedByReopenAt" = statement_timestamp() AT TIME ZONE 'UTC', "purposeConfirmedAt" = NULL, "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
  FROM "Initiative" i WHERE i."id" = p."initiativeId" AND p."status" = 'PENDING_DOUBLE_CHECK' AND i."status" = 'FUNDRAISING';
UPDATE "OutboxMessage" o SET "status" = 'CANCELLED', "payloadJson" = '{}'::jsonb
  FROM "DoubleCheckChallenge" c JOIN "EscrowPayout" p ON p."id" = c."payoutId"
 WHERE p."voidedByReopenAt" IS NOT NULL AND c."consumedAt" IS NULL AND c."revokedAt" IS NULL
   AND o."idempotencyKey" = 'doubleCheck.pending:' || c."id" AND o."status" IN ('PENDING', 'SENDING', 'FAILED');
UPDATE "DoubleCheckChallenge" c SET "revokedAt" = statement_timestamp() AT TIME ZONE 'UTC'
  FROM "EscrowPayout" p WHERE p."id" = c."payoutId" AND p."voidedByReopenAt" IS NOT NULL AND c."consumedAt" IS NULL AND c."revokedAt" IS NULL;

CREATE OR REPLACE FUNCTION "initiative_void_pending_payout"() RETURNS trigger AS $$
DECLARE
  v_payout INTEGER;
  v_at TIMESTAMP(3) := statement_timestamp() AT TIME ZONE 'UTC';
BEGIN
  UPDATE "EscrowPayout" SET "voidedByReopenAt" = v_at, "purposeConfirmedAt" = NULL, "updatedAt" = v_at
   WHERE "initiativeId" = NEW."id" AND "status" = 'PENDING_DOUBLE_CHECK'
  RETURNING "id" INTO v_payout;
  IF v_payout IS NULL THEN
    RETURN NULL;
  END IF;
  -- Igual que al cancelar una campaña: los enlaces abiertos dejan de valer y sus emails sin enviar no salen.
  UPDATE "OutboxMessage" o SET "status" = 'CANCELLED', "payloadJson" = '{}'::jsonb
    FROM "DoubleCheckChallenge" c
   WHERE c."payoutId" = v_payout AND c."consumedAt" IS NULL AND c."revokedAt" IS NULL
     AND o."idempotencyKey" = 'doubleCheck.pending:' || c."id" AND o."status" IN ('PENDING', 'SENDING', 'FAILED');
  UPDATE "DoubleCheckChallenge" SET "revokedAt" = v_at WHERE "payoutId" = v_payout AND "consumedAt" IS NULL AND "revokedAt" IS NULL;
  INSERT INTO "AuditLog" ("occurredAt", "actorType", "organizationId", "action", "targetType", "targetId", "metadataJson")
  VALUES (v_at, 'SYSTEM', NEW."organizationId", 'payout.voided_on_reopen', 'EscrowPayout', v_payout::text, jsonb_build_object('initiativeId', NEW."id"));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Initiative_void_pending_payout" AFTER UPDATE OF "status" ON "Initiative"
  FOR EACH ROW WHEN (OLD."status" = 'GOAL_REACHED' AND NEW."status" = 'FUNDRAISING')
  EXECUTE FUNCTION "initiative_void_pending_payout"();

-- `search_path` fijo, con pg_temp al final (como desde el Sprint 5.10b).
DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'initiative_void_pending_payout()', v_schema);
END
$$;
