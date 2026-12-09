-- Sprint 5.20c3c · Volver a revisar un contracargo cerrado, avisos de PAYCOMET revisados a mano o repetidos y la liquidación de una campaña devuelta o cancelada
-- (N35, N48, N67, N83, N89). Primera parte: solo los tipos.
--
-- PostgreSQL no deja usar un valor que se acaba de añadir a un tipo en la misma transacción, y la segunda migración los usa en sus `CHECK` y en sus guardas. Por
-- eso los tipos van aquí, en su propio archivo, y las tablas, las columnas y las guardas en `20261230090100_chargeback_reviews`.

-- Lo que KORUM debe devolver a una entidad tras revisar a su favor un contracargo que se le reclamó (N35): lo que ya había pagado de esa reclamación, que KORUM
-- le devuelve por transferencia a su cuenta verificada.
ALTER TYPE "LedgerAccount" ADD VALUE 'ORG_REVIEW_RETURNS_PAYABLE';

-- La revisión a favor de la entidad (lo que se perdona y lo que se le debe devolver) y la transferencia con la que KORUM se lo devuelve.
ALTER TYPE "LedgerJournalKind" ADD VALUE 'CHARGEBACK_REVIEW';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'CHARGEBACK_REVIEW_RETURN';

-- La liquidación de una campaña que esperaba firmas y que ya no saldrá: la campaña se devuelve o se cancela (N83, segunda parte).
ALTER TYPE "PayoutStatus" ADD VALUE 'CANCELLED';

-- Un aviso de PAYCOMET que no se podrá asentar nunca y que el Super-Admin ha revisado a mano (N48): sale de la conciliación.
ALTER TYPE "WebhookStatus" ADD VALUE 'REVIEWED';

-- Una devolución de una revisión que KORUM aún no ha transferido a la entidad (N35), y una baja que lleva días esperando sin deuda ni contracargos (N89).
ALTER TYPE "OpsAlertType" ADD VALUE 'CHARGEBACK_REVIEW_RETURN_PENDING';
ALTER TYPE "OpsAlertType" ADD VALUE 'EXIT_WAITING';

-- Un segundo aviso de devolución de PAYCOMET, distinto del primero, por el mismo importe de un pedido ya devuelto (N67): no se asienta y se revisa a mano.
ALTER TYPE "OpsAlertType" ADD VALUE 'REFUND_NOTICE_REPEATED';
