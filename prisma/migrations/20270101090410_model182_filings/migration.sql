-- Sprint 5.22a (QA-FIS14): cada fichero del Modelo 182 que genera una entidad, con su número de justificante, para preparar después una declaración
-- complementaria con solo los donantes que faltaban. Por donante solo el HMAC de su NIF y el importe.
CREATE TYPE "Model182FilingKind" AS ENUM ('NORMAL', 'COMPLEMENTARY', 'SUBSTITUTE');

CREATE TABLE "Model182Filing" (
    "id" SERIAL NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "declarationNumber" VARCHAR(13) NOT NULL,
    "kind" "Model182FilingKind" NOT NULL,
    "previousDeclarationNumber" VARCHAR(13),
    "donorCount" INTEGER NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "donorsJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Model182Filing_pkey" PRIMARY KEY ("id"),
    -- Diseño de registro, posiciones 108-120 y 123-135: 13 cifras que empiezan por 182 y no son todo ceros después.
    CONSTRAINT "Model182Filing_number_check" CHECK ("declarationNumber" ~ '^182[0-9]{10}$' AND "declarationNumber" <> '1820000000000'),
    CONSTRAINT "Model182Filing_previous_check" CHECK (
      CASE "kind"
        WHEN 'NORMAL' THEN "previousDeclarationNumber" IS NULL
        ELSE "previousDeclarationNumber" ~ '^182[0-9]{10}$' AND "previousDeclarationNumber" <> '1820000000000' AND "previousDeclarationNumber" <> "declarationNumber"
      END
    ),
    CONSTRAINT "Model182Filing_totals_check" CHECK ("donorCount" >= 0 AND "totalCents" >= 0 AND "fiscalYear" >= 2024)
);

CREATE UNIQUE INDEX "Model182Filing_organizationId_fiscalYear_declarationNumber_key" ON "Model182Filing"("organizationId", "fiscalYear", "declarationNumber");

ALTER TABLE "Model182Filing" ADD CONSTRAINT "Model182Filing_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
