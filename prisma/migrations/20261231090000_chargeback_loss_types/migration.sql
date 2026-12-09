-- Sprint 5.20c3d · Quién asume un contracargo perdido, la comisión de PAYCOMET que paga la entidad, los plazos y adjuntos de un caso y deshacer la revisión de un
-- aviso de PAYCOMET (decisiones 224 a 228 y 231). Primera parte: solo los tipos (PostgreSQL no deja usar en la misma transacción un valor recién añadido a un
-- tipo; las columnas y las guardas van en `20261231090100_chargeback_losses`).

-- La tasa de PAYCOMET de un contracargo que asume la entidad (decisión 225): lo que KORUM recupera, sin su IVA (la cuota va a `TAX_PAYABLE_VAT`).
ALTER TYPE "LedgerAccount" ADD VALUE 'CHARGEBACK_FEES_RECOVERED';

-- Su línea en la factura completa a la entidad, con el IVA encima de la tasa, como los demás costes de PAYCOMET que paga la entidad (decisiones 173 y 179).
ALTER TYPE "InvoiceLineKind" ADD VALUE 'CHARGEBACK_FEE';

-- Perdido ante el banco sin fallo de KORUM, lo asume la entidad (decisión 224): el motivo normal de reclamarlo. Los cuatro de antes siguen en la lista.
ALTER TYPE "ChargebackClaimReason" ADD VALUE 'DISPUTE_LOST' BEFORE 'EVENT_NOT_HELD';

-- Por qué lo asume KORUM (decisión 224): un fallo técnico o de gestión de KORUM, o que no se le puede reclamar a la entidad (nada de ese dinero le llegó o ya está
-- cerrada; entonces KORUM lo reclama fuera de la plataforma si se perdió sin fallo suyo, condiciones §15.3).
CREATE TYPE "ChargebackKorumReason" AS ENUM ('DUPLICATE_CHARGE', 'PLATFORM_ERROR', 'DEFENSE_NOT_SUBMITTED', 'OTHER_KORUM_FAULT', 'NOTHING_REACHED_ENTITY', 'ENTITY_CLOSED');

-- Adjuntos del buzón prioritario de la entidad (decisión 226): lo que acredita un pago disputado o apoya la revisión de un contracargo.
ALTER TYPE "FilePurpose" ADD VALUE 'SUPPORT_ATTACHMENT';
