-- Retirada del monedero con saldo de Mi Hucha (Sprint 5.24b, decisión 38): KORUM no guarda saldo. La aportación mensual (`PLEDGE`) no cambia.
-- Los valores de los enums del libro mayor (`FAMILY_WALLET`, `PAYIN_HUCHA_TOPUP`) se quedan porque PostgreSQL no deja quitarlos sin recrear el tipo sobre
-- tablas inmutables, como con `SELF_BOOST`: la base ya no deja crear ninguno.

-- Nunca hubo dinero en un monedero: si algo lo desmintiera, la migración se para en lugar de borrarlo.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "WalletTransaction")
     OR EXISTS (SELECT 1 FROM "User" WHERE "walletBalanceCents" <> 0)
     OR EXISTS (SELECT 1 FROM "EscrowLedgerEntry" WHERE "account" = 'FAMILY_WALLET')
     OR EXISTS (SELECT 1 FROM "LedgerJournal" WHERE "kind" = 'PAYIN_HUCHA_TOPUP' OR "walletTxId" IS NOT NULL) THEN
    RAISE EXCEPTION 'KORUM_WALLET_HAS_DATA: hay movimientos o saldo de monedero; no se puede retirar sin revisarlos';
  END IF;
END;
$$;

-- Los ajustes del monedero: el modo vuelve a apagado y se borran el proveedor y su clave.
UPDATE "PlatformSetting" SET "valueJson" = '"DISABLED"'::jsonb, "version" = "version" + 1 WHERE "key" = 'hucha.mode' AND "valueJson" = '"REGULATED_WALLET"'::jsonb;
DELETE FROM "PlatformSetting" WHERE "key" = 'hucha.walletProvider';
DELETE FROM "PlatformSecret" WHERE "key" = 'hucha.walletApiKey';

-- La guarda del borrado de aceptaciones legales ya no mira movimientos del monedero (el resto es la de la migración `sponsor_screens`).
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
  IF OLD."source" = 'pago'
     AND OLD."contributionId" IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM "Contribution" c
       WHERE c."id" = OLD."contributionId"
         AND c."status" IN ('PENDING', 'FAILED')
         AND NOT EXISTS (SELECT 1 FROM "LedgerJournal" j WHERE j."contributionId" = c."id")
         AND NOT EXISTS (SELECT 1 FROM "EscrowPayoutSplit" ps WHERE ps."contributionId" = c."id")
         AND EXISTS (SELECT 1 FROM "Sponsor" s WHERE s."id" = c."sponsorId" AND s."paidAt" IS NULL AND s."createdAt" <= CURRENT_TIMESTAMP - INTERVAL '30 days')
     ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'KORUM_IMMUTABLE: una aceptación de un texto legal solo se borra con el alta sin verificar a la que pertenece, con el pago de un comercio que nunca se cobró o 6 años después del cierre de su entidad (LegalAcceptance %)', OLD."id" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.%s SET search_path = %I, pg_catalog, pg_temp', v_schema, 'legal_acceptance_delete_guard()', v_schema);
END;
$$;

ALTER TABLE "LedgerJournal" DROP CONSTRAINT "LedgerJournal_walletTxId_fkey";
ALTER TABLE "LedgerJournal" DROP COLUMN "walletTxId";
DROP TABLE "WalletTransaction";
DROP TYPE "WalletTxType";
DROP TYPE "WalletTxStatus";
DROP INDEX "User_walletExternalId_key";
ALTER TABLE "User" DROP COLUMN "walletBalanceCents", DROP COLUMN "walletProvider", DROP COLUMN "walletExternalId";

ALTER TABLE "EscrowLedgerEntry" ADD CONSTRAINT "EscrowLedgerEntry_no_family_wallet" CHECK ("account" <> 'FAMILY_WALLET');
ALTER TABLE "LedgerJournal" ADD CONSTRAINT "LedgerJournal_no_hucha_topup" CHECK ("kind" <> 'PAYIN_HUCHA_TOPUP');
