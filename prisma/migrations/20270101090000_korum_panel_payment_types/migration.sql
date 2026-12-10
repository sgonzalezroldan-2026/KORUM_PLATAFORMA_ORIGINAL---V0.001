-- Sprint 5.20c4 · Pagar a KORUM desde el panel algo que no es una deuda (N58, N81; decisiones 198 y 232 a 235). Primera parte: solo los tipos.
--
-- PostgreSQL no deja usar un valor que se acaba de añadir a un tipo en la misma transacción, y la segunda migración los usa en sus `CHECK` y en sus guardas. Por
-- eso los tipos van aquí y las tablas y las guardas en `20270101090100_korum_panel_payments`.

-- Para qué es un pago desde el panel (pedido `KE`): una deuda (Sprint 5.20c2), una aportación voluntaria a KORUM (decisión 232) o un servicio que el Super-Admin
-- pide a la entidad con su concepto e importe (decisión 233).
CREATE TYPE "EntityPaymentPurpose" AS ENUM ('DEBT', 'VOLUNTARY', 'SERVICE');

-- Un servicio pedido: pendiente hasta que la entidad lo paga o el Super-Admin lo retira (decisión 234); un contracargo de su pago lo vuelve a dejar pendiente.
CREATE TYPE "KorumServiceRequestStatus" AS ENUM ('OPEN', 'PAID', 'WITHDRAWN');

-- Ingresos nuevos de KORUM, fuera de las seis fuentes (como las penalizaciones): la aportación voluntaria de una entidad, sin IVA (decisión 232), y la base de los
-- servicios, con su IVA aparte en `TAX_PAYABLE_VAT` (decisión 233).
ALTER TYPE "LedgerAccount" ADD VALUE 'KORUM_REVENUE_ENTITY_SUPPORT';
ALTER TYPE "LedgerAccount" ADD VALUE 'KORUM_REVENUE_SERVICES';

-- El cobro de una aportación o de un servicio y su contracargo. La devolución de lo que sobra sigue siendo `ENTITY_DEBT_PAYMENT_REFUND` (las mismas líneas).
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_KORUM_PAYMENT';
ALTER TYPE "LedgerJournalKind" ADD VALUE 'ENTITY_KORUM_PAYMENT_CHARGEBACK';

-- La consola avisa cuando el banco de la entidad devuelve una aportación o el pago de un servicio.
ALTER TYPE "OpsAlertType" ADD VALUE 'KORUM_PAYMENT_CHARGEBACK';

-- La línea de la factura de un servicio, con su IVA encima.
ALTER TYPE "InvoiceLineKind" ADD VALUE 'KORUM_SERVICE';
