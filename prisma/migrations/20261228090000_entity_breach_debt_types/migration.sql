-- Sprint 5.20c3 · Deuda por incumplimiento que pone el Super-Admin (N33, decisiones 196 y 213). Primera parte: solo los tipos.
--
-- PostgreSQL no deja usar un valor que se acaba de añadir a un tipo en la misma transacción, y la segunda migración los usa en sus `CHECK` y en sus guardas. Por
-- eso los tipos van aquí, en su propio archivo, y las columnas y las guardas en `20261228090100_entity_breach_debts`.

-- La deuda que pone el Super-Admin por un incumplimiento de las condiciones (campaña al 0 % con el dinero en otro destino u otro incumplimiento).
ALTER TYPE "EntityDebtOrigin" ADD VALUE 'BREACH';

-- Lo que la entidad debe por un incumplimiento, aparte de los cargos y de lo reclamado tras un contracargo, y el ingreso de una penalización (sin IVA).
ALTER TYPE "LedgerAccount" ADD VALUE 'ORG_BREACH_RECEIVABLE';
ALTER TYPE "LedgerAccount" ADD VALUE 'KORUM_REVENUE_PENALTY';

-- El asiento con el que nace esa deuda.
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_BREACH_DEBT';

-- Comisión que correspondía (IVA dentro, factura completa) o penalización por incumplimiento (indemnización sin IVA, art. 78.Tres.1.º de la Ley del IVA).
CREATE TYPE "EntityBreachKind" AS ENUM ('COMMISSION', 'PENALTY');

-- El motivo, de una lista cerrada.
CREATE TYPE "EntityBreachReason" AS ENUM ('EXEMPT_PURPOSE_MISUSE', 'OTHER_BREACH');
