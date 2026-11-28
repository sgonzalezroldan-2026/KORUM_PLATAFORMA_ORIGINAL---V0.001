-- =============================================================================
-- KORUM · Sprint 5.16a · Comercios en dos modos: motor (N4, decisión 23)
--
-- 1. Cada entidad elige el modo de sus comercios: donación (por defecto) o publicidad, que exige su declaración de que puede facturar con IVA.
--    Un cambio de modo solo afecta a los pagos nuevos: cada patrocinio guarda el modo con el que se pagó.
-- 2. La gestión de KORUM tiene dos porcentajes: el de un comercio que dona y el de uno en publicidad (el de siempre).
-- 3. En publicidad, el comercio paga además el IVA de la entidad sobre el nivel. Espera en su cuenta (`SPONSOR_ENTITY_VAT`) hasta que la entidad lo
--    admite y entonces pasa a su Fondo de actividades (decisión del promotor del 2026-11-27); si no lo admite, se devuelve con todo lo demás.
-- 4. El mismo comercio se reconoce por su NIF dentro de la entidad (HMAC) y un pago nuevo de un comercio ya admitido en publicidad es una ampliación.
-- =============================================================================

CREATE TYPE "SponsorMode" AS ENUM ('DONATION', 'ADVERTISING');
CREATE TYPE "ActivityFundDepositKind" AS ENUM ('EXPIRED_POOL', 'ENTITY_VAT');
ALTER TYPE "LedgerAccount" ADD VALUE 'SPONSOR_ENTITY_VAT';

-- 2. Gestión de un comercio que dona: de partida, la misma que la de publicidad.
ALTER TABLE "GlobalConfig" ADD COLUMN "sponsorDonationFeeBps" INTEGER NOT NULL DEFAULT 1500;
UPDATE "GlobalConfig" SET "sponsorDonationFeeBps" = "sponsorFeeBps";
ALTER TABLE "GlobalConfig" ADD CONSTRAINT "GlobalConfig_sponsor_fee_check" CHECK ("sponsorFeeBps" BETWEEN 0 AND 10000 AND "sponsorDonationFeeBps" BETWEEN 0 AND 10000);
ALTER TABLE "Organization" ADD COLUMN "sponsorDonationFeeBps" INTEGER NOT NULL DEFAULT 1500;
UPDATE "Organization" SET "sponsorDonationFeeBps" = "sponsorFeeBps";
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_sponsor_fee_check" CHECK ("sponsorFeeBps" BETWEEN 0 AND 10000 AND "sponsorDonationFeeBps" BETWEEN 0 AND 10000);

-- 1. Modo de la entidad. Todas empiezan en donación (decisión 23); la publicidad pide la declaración, con su fecha y quién la hizo.
ALTER TABLE "Organization" ADD COLUMN "sponsorMode" "SponsorMode" NOT NULL DEFAULT 'DONATION';
ALTER TABLE "Organization" ADD COLUMN "sponsorVatDeclaredAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "sponsorVatDeclaredById" TEXT;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_sponsor_mode_check"
  CHECK (("sponsorMode" = 'DONATION') = ("sponsorVatDeclaredAt" IS NULL) AND ("sponsorVatDeclaredAt" IS NULL) = ("sponsorVatDeclaredById" IS NULL));

-- Patrocinio: los que ya existen se pagaron como hoy (publicidad, sin IVA de la entidad). Los nuevos llevan el modo de su entidad.
ALTER TABLE "Sponsor" ADD COLUMN "mode" "SponsorMode" NOT NULL DEFAULT 'ADVERTISING';
ALTER TABLE "Sponsor" ADD COLUMN "entityVatCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Sponsor" ADD COLUMN "cifHmac" TEXT;
ALTER TABLE "Sponsor" ADD COLUMN "amplifiesId" INTEGER;
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_amplifiesId_fkey" FOREIGN KEY ("amplifiesId") REFERENCES "Sponsor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- El IVA de la entidad solo existe en publicidad; una ampliación es siempre de publicidad, no se renueva ni se encadena.
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_entity_vat_check" CHECK ("entityVatCents" >= 0 AND ("mode" = 'ADVERTISING' OR "entityVatCents" = 0));
ALTER TABLE "Sponsor" ADD CONSTRAINT "Sponsor_amplification_check" CHECK ("amplifiesId" IS NULL OR ("mode" = 'ADVERTISING' AND "renewedFromId" IS NULL AND "amplifiesId" <> "id"));
CREATE INDEX "Sponsor_amplifiesId_idx" ON "Sponsor"("amplifiesId");
CREATE INDEX "Sponsor_organizationId_cifHmac_idx" ON "Sponsor"("organizationId", "cifHmac");

-- 3. El Fondo distingue la bolsa vencida del IVA de la entidad.
ALTER TABLE "ActivityFundDeposit" ADD COLUMN "kind" "ActivityFundDepositKind" NOT NULL DEFAULT 'EXPIRED_POOL';
