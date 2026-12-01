import { describe, expect, it } from 'vitest';
import { heldRefundActions, heldRefundAlertKey, heldRefundBlocksPayout, heldRefundOfAlert, partialRefundReviewSchema, type HeldRefundState } from '@/core/finance/partial-refund-review-rules';
import { notificationFromStoredPayload, notificationHash, verifyPaycometNotification } from '@/services/payments/paycomet-notification';

/**
 * QA-PAY23 (Sprint 5.19c, N27) · Reglas puras de la revisión de una devolución parcial retenida y lectura de un aviso de PAYCOMET guardado. Lo que toca la base
 * de datos, en `tests/integration/held-partial-refunds.spec.ts`.
 */

const held = (overrides: Partial<HeldRefundState> = {}): HeldRefundState => ({ status: 'ON_HOLD', escrowCents: 600, sending: false, settled: false, completed: true, pendingNotices: 1, inFlightNotices: 0, unmatchedNotices: 0, fitsCharge: true, ...overrides });

describe('qué se puede hacer con una devolución retenida', () => {
  it('vales con un contracargo pendiente: solo anularla (liberarla devolvería dos veces), y la liquidación espera', () => {
    expect(heldRefundActions(held())).toEqual({ outcomes: ['CANCELLED'], blocks: { RELEASED: 'NOTICE_PENDING' }, none: null });
    expect(heldRefundBlocksPayout(held())).toBe(true);
  });

  it('sin ningún aviso: solo liberarla (anularla le quitaría a quien pagó su devolución), también la gestión de Mi Hucha', () => {
    expect(heldRefundActions(held({ pendingNotices: 0 }))).toEqual({ outcomes: ['RELEASED'], blocks: { CANCELLED: 'NO_NOTICE' }, none: null });
    expect(heldRefundActions(held({ escrowCents: 0, pendingNotices: 0 }))).toEqual({ outcomes: ['RELEASED'], blocks: { CANCELLED: 'NO_NOTICE' }, none: null });
  });

  it('la gestión de Mi Hucha que ya no cabe en lo que la liquidación dejó del cobro, sin aviso: nada que hacer aquí, y no hace esperar a la liquidación', () => {
    const state = held({ escrowCents: 0, pendingNotices: 0, fitsCharge: false, settled: true });
    expect(heldRefundActions(state)).toEqual({ outcomes: [], blocks: { RELEASED: 'CHARGE_ALREADY_SPLIT', CANCELLED: 'NO_NOTICE' }, none: 'CHARGE_ALREADY_SPLIT' });
    expect(heldRefundBlocksPayout(state)).toBe(false);
  });

  it('la gestión de Mi Hucha con el contracargo pendiente se anula; con el resto ya aprobado para devolver, no (descuadraría las devoluciones pendientes)', () => {
    expect(heldRefundActions(held({ escrowCents: 0, settled: true }))).toMatchObject({ outcomes: ['CANCELLED'] });
    // Con el contracargo por asentar, la liquidación espera: sin anularla, la donación que el banco retiró se repartiría a la entidad.
    expect(heldRefundBlocksPayout(held({ escrowCents: 0 }))).toBe(true);
    expect(heldRefundActions(held({ escrowCents: 0, completed: false }))).toMatchObject({ outcomes: [], none: 'REST_REFUND_PENDING' });
  });

  it('vales de una venta ya liquidada o con un aviso que no es por el cobro entero: nada que hacer aquí y la liquidación no espera', () => {
    expect(heldRefundActions(held({ settled: true }))).toMatchObject({ outcomes: [], none: 'SETTLED_SALE' });
    expect(heldRefundActions(held({ unmatchedNotices: 1 }))).toEqual({ outcomes: [], blocks: {}, none: 'NOTICE_UNMATCHED' });
    expect(heldRefundBlocksPayout(held({ unmatchedNotices: 1 }))).toBe(false);
  });

  it('una ya devuelta o que se estaba enviando sin respuesta: nada que hacer aquí; una pendiente o anulada, nada que revisar', () => {
    expect(heldRefundActions(held({ status: 'REFUNDED' }))).toEqual({ outcomes: [], blocks: {}, none: 'ALREADY_REFUNDED' });
    // Un aviso que otra entrega procesa ahora mismo: se espera (puede ser un contracargo), y la liquidación no se queda esperándolo.
    expect(heldRefundActions(held({ inFlightNotices: 1 }))).toEqual({ outcomes: [], blocks: {}, none: 'NOTICE_IN_FLIGHT' });
    expect(heldRefundBlocksPayout(held({ inFlightNotices: 1 }))).toBe(false);
    expect(heldRefundActions(held({ sending: true }))).toEqual({ outcomes: [], blocks: {}, none: 'SENDING_UNKNOWN' });
    expect(heldRefundBlocksPayout(held({ sending: true }))).toBe(false);
    expect(heldRefundActions(held({ status: 'PENDING' }))).toEqual({ outcomes: [], blocks: {}, none: null });
    expect(heldRefundActions(held({ status: 'CANCELLED' }))).toEqual({ outcomes: [], blocks: {}, none: null });
  });
});

describe('la nota de la revisión', () => {
  it('pide una salida de la lista y una nota de 20 caracteres o más, sin datos personales ni enlaces', () => {
    expect(partialRefundReviewSchema.safeParse({ outcome: 'CANCELLED', note: 'Revisado con PAYCOMET: contracargo real.' }).success).toBe(true);
    expect(partialRefundReviewSchema.safeParse({ outcome: 'CANCELLED', note: 'corta' }).success).toBe(false);
    expect(partialRefundReviewSchema.safeParse({ outcome: 'WON', note: 'Revisado con PAYCOMET: contracargo real.' }).success).toBe(false);
    expect(partialRefundReviewSchema.safeParse({ outcome: 'RELEASED', note: 'Lo confirmó familia@correo.example por teléfono.' }).success).toBe(false);
    expect(partialRefundReviewSchema.safeParse({ outcome: 'RELEASED', note: 'Revisado con PAYCOMET: contracargo real.', extra: true }).success).toBe(false);
  });

  it('la clave de su alerta va y vuelve; otra clave no es de una devolución retenida', () => {
    expect(heldRefundOfAlert(heldRefundAlertKey(42))).toBe(42);
    expect(heldRefundOfAlert('REFUND_STUCK:42')).toBeNull();
    expect(heldRefundOfAlert('PARTIAL_REFUND_HELD:abc')).toBeNull();
  });
});

describe('un aviso de PAYCOMET guardado se vuelve a montar igual que al recibirlo', () => {
  const secrets = { accountCode: 'ACC123', terminal: '4242', password: 'contraseña-de-pruebas' };
  const fields = { TransactionType: '106', Order: 'KV-1', Amount: '861', Currency: 'EUR', BankDateTime: '20261201101500', Response: 'OK' };
  const raw = new URLSearchParams({ ...fields, AccountCode: secrets.accountCode, TpvID: secrets.terminal, AuthCode: 'AUTH1', NotificationHash: notificationHash(fields, secrets) }).toString();

  it('mismo tipo, importe, pedido, fecha e identificador que el original, sin tarjeta', () => {
    const check = verifyPaycometNotification(raw, 'application/x-www-form-urlencoded', secrets);
    if (!check.valid) throw new Error('la notificación de prueba debería ser válida');
    const rebuilt = notificationFromStoredPayload(check.notification.externalEventId, check.notification.payload);
    expect(rebuilt).toEqual({ ...check.notification, card: null });
    expect(rebuilt).toMatchObject({ kind: 'CHARGEBACK', amountCents: 861, order: 'KV-1', occurredAt: new Date('2026-12-01T10:15:00Z') });
  });

  it('lo guardado sin la forma esperada no se monta', () => {
    expect(notificationFromStoredPayload('x', null)).toBeNull();
    expect(notificationFromStoredPayload('x', { ...fields, Amount: '8,61' })).toBeNull();
    expect(notificationFromStoredPayload('x', { Order: 'KV-1' })).toBeNull();
  });
});
