import type { LegalDocument } from './legal-catalog';

/** Qué texto acepta cada pago (Sprint 5.15, decisión 48). Aparte de `payment-terms.ts`, que valida con `zod`, para que el formulario del pago no lo descargue (SESIÓN Q1). */
export type PaymentTermsKind = 'DONATION' | 'TICKET' | 'VOUCHER' | 'PLEDGE' | 'SPONSOR';

export const PAYMENT_TERMS_DOCUMENT: Readonly<Record<PaymentTermsKind, LegalDocument>> = {
  DONATION: 'terminos',
  TICKET: 'condiciones-entradas-y-vales',
  VOUCHER: 'condiciones-entradas-y-vales',
  PLEDGE: 'condiciones-aportacion-mensual',
  SPONSOR: 'condiciones-comercios'
};
