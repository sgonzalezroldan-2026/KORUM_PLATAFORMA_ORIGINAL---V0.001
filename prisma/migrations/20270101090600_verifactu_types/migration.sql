-- Sprint 5.23 · Veri*factu (decisiones 246 a 249). Los valores nuevos de los tipos van en una migración aparte: PostgreSQL no deja usar en la misma
-- transacción un valor que se acaba de añadir a un tipo (la migración siguiente los usa en sus comprobaciones y en su relleno).

-- Una factura emitida con el envío a la AEAT apagado: no lleva QR ni leyenda y no entra nunca en la cola de envío.
ALTER TYPE "InvoiceVerifactuStatus" ADD VALUE 'NOT_SUBMITTED';

-- Entorno de la AEAT de cada factura y resultado de cada envío.
CREATE TYPE "VerifactuEnvironment" AS ENUM ('TEST', 'PRODUCTION');
CREATE TYPE "VerifactuSubmissionOutcome" AS ENUM ('CORRECT', 'PARTIALLY_CORRECT', 'INCORRECT', 'REJECTED_ENVELOPE', 'UNAVAILABLE', 'UNKNOWN');

-- Alertas de la cola de envío.
ALTER TYPE "OpsAlertType" ADD VALUE 'VERIFACTU_SUBMISSION_FAILING';
ALTER TYPE "OpsAlertType" ADD VALUE 'VERIFACTU_RECORD_REJECTED';
ALTER TYPE "OpsAlertType" ADD VALUE 'VERIFACTU_RECORD_WITH_ERRORS';
