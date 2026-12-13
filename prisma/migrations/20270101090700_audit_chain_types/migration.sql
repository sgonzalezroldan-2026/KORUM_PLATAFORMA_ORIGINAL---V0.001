-- Sprint 5.11a · Endurecimiento (P18): alerta de la cadena de huellas de la auditoría. El valor nuevo va en una migración aparte: PostgreSQL no deja usar en la
-- misma transacción un valor que se acaba de añadir a un tipo.
ALTER TYPE "OpsAlertType" ADD VALUE 'AUDIT_CHAIN_BROKEN';
