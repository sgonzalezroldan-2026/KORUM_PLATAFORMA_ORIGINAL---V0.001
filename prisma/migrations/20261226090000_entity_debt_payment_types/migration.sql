-- Sprint 5.20c2 · La entidad paga lo que debe desde su panel (N55; decisiones 188, 195, 201 y 203). Primera parte: solo los tipos.
--
-- PostgreSQL no deja usar un valor que se acaba de añadir a un tipo en la misma transacción, y la segunda migración los usa en sus `CHECK` y en sus guardas. Por
-- eso los tipos van aquí, en su propio archivo, y las tablas y las guardas en `20261226090100_entity_debt_payments`.

-- Lo que mueve una deuda: el pago desde el panel y, si el banco de la entidad lo devuelve (contracargo), su vuelta atrás (decisión 203).
ALTER TYPE "EntityDebtMovementKind" ADD VALUE 'PANEL_PAYMENT';
ALTER TYPE "EntityDebtMovementKind" ADD VALUE 'PANEL_PAYMENT_REVERSED';

-- Asientos del pago de una deuda: el cobro, la devolución de lo que sobra y el contracargo.
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_DEBT_PAYMENT';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_DEBT_PAYMENT_REFUND';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_DEBT_PAYMENT_CHARGEBACK';

-- La consola avisa cuando el banco de la entidad devuelve un pago de deuda (decisión 203).
ALTER TYPE "OpsAlertType" ADD VALUE 'ENTITY_DEBT_PAYMENT_CHARGEBACK';

-- Pedir un acuerdo a KORUM desde el buzón prioritario del panel (decisión 195).
ALTER TYPE "SupportTopic" ADD VALUE 'DEBT_AGREEMENT';

CREATE TYPE "EntityDebtPaymentStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'CHARGEBACK');
