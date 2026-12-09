import { describe, expect, it } from 'vitest';
import {
  chargebackReviewLines,
  chargebackReviewSchema,
  inFavorFigures,
  isValidReviewReturnReference,
  offsetAgainstReview,
  reviewPendingCents,
  reviewReturnAlertKey,
  reviewReturnLines,
  reviewReturnSchema
} from '@/core/finance/chargeback-case-review-rules';

/**
 * Sprint 5.20c3c, N35 (condiciones para entidades §7.4): volver a revisar un contracargo cerrado que se reclamó a la entidad. A favor de la entidad se perdona lo
 * que quedaba y se le devuelve, por transferencia de KORUM, lo que ya pagó (sin lo que su banco le devolvió); todo lo pierde KORUM.
 */

const ORG = 'org-1';
const EXPLANATION = 'La entidad demostró que el evento se celebró en la fecha anunciada.';

describe('lo que mueve una revisión a favor de la entidad', () => {
  it('perdona lo que quedaba y devuelve lo pagado por liquidación y desde el panel, sin lo que el banco le devolvió', () => {
    const movements = [
      { kind: 'PAYOUT_COLLECTION' as const, amountCents: 1_000 },
      { kind: 'PANEL_PAYMENT' as const, amountCents: 800 },
      { kind: 'PANEL_PAYMENT_REVERSED' as const, amountCents: 300 }
    ];
    // 2.500 de deuda: 1.000 + 800 − 300 pagados (1.500) y quedan 1.000.
    expect(inFavorFigures({ originalCents: 2_500, outstandingCents: 1_000 }, movements)).toEqual({ forgivenCents: 1_000, returnCents: 1_500 });
  });

  it('lo que KORUM ya había rebajado o dejado de reclamar no se devuelve: la entidad nunca lo pagó', () => {
    const movements = [
      { kind: 'FORGIVEN' as const, amountCents: 400 },
      { kind: 'WRITTEN_OFF' as const, amountCents: 100 },
      { kind: 'PANEL_PAYMENT' as const, amountCents: 500 }
    ];
    expect(inFavorFigures({ originalCents: 2_500, outstandingCents: 1_500 }, movements)).toEqual({ forgivenCents: 1_500, returnCents: 500 });
    // Saldada del todo sin pagar nada (todo dejado de reclamar): nada que perdonar ni devolver.
    expect(inFavorFigures({ originalCents: 2_500, outstandingCents: 0 }, [{ kind: 'WRITTEN_OFF', amountCents: 2_500 }])).toEqual({ forgivenCents: 0, returnCents: 0 });
  });

  it('si los movimientos no cuadran con la deuda, no calcula nada', () => {
    expect(() => inFavorFigures({ originalCents: 2_500, outstandingCents: 1_000 }, [{ kind: 'PANEL_PAYMENT', amountCents: 1_000 }])).toThrow(RangeError);
    expect(() => inFavorFigures({ originalCents: 2_500, outstandingCents: 2_500 }, [{ kind: 'PANEL_PAYMENT_REVERSED', amountCents: 100 }])).toThrow(RangeError);
    expect(() => inFavorFigures({ originalCents: 2_500.5, outstandingCents: 0 }, [])).toThrow();
  });
});

describe('asientos de la revisión y de la transferencia', () => {
  it('la revisión carga en las pérdidas de KORUM lo perdonado y lo devuelto, y cuadra', () => {
    const lines = chargebackReviewLines({ organizationId: ORG, forgivenCents: 1_000, returnCents: 1_500 });
    expect(lines).toEqual([
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 2_500, organizationId: ORG },
      { account: 'ORG_CLAIMS_RECEIVABLE', direction: 'CREDIT', amountCents: 1_000, organizationId: ORG },
      { account: 'ORG_REVIEW_RETURNS_PAYABLE', direction: 'CREDIT', amountCents: 1_500, organizationId: ORG }
    ]);
    // Solo lo perdonado o solo lo devuelto: una sola línea al haber.
    expect(chargebackReviewLines({ organizationId: ORG, forgivenCents: 0, returnCents: 700 }).map((line) => line.account)).toEqual(['CHARGEBACK_LOSSES', 'ORG_REVIEW_RETURNS_PAYABLE']);
    expect(chargebackReviewLines({ organizationId: ORG, forgivenCents: 700, returnCents: 0 }).map((line) => line.account)).toEqual(['CHARGEBACK_LOSSES', 'ORG_CLAIMS_RECEIVABLE']);
    expect(() => chargebackReviewLines({ organizationId: ORG, forgivenCents: 0, returnCents: 0 })).toThrow(RangeError);
    expect(() => chargebackReviewLines({ organizationId: ORG, forgivenCents: -1, returnCents: 5 })).toThrow(RangeError);
  });

  it('la transferencia sale de los fondos de KORUM hacia la entidad, siempre por más de 0', () => {
    expect(reviewReturnLines(ORG, 1_500)).toEqual([
      { account: 'ORG_REVIEW_RETURNS_PAYABLE', direction: 'DEBIT', amountCents: 1_500, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 1_500, organizationId: ORG }
    ]);
    expect(() => reviewReturnLines(ORG, 0)).toThrow(RangeError);
  });
});

describe('lo que queda por transferir y el contracargo de un pago de esa deuda', () => {
  it('lo que queda es lo debido menos lo que el banco ya le devolvió; 0 si ya se transfirió', () => {
    expect(reviewPendingCents({ returnCents: 1_500, returnOffsetCents: 0, returnedAt: null })).toBe(1_500);
    expect(reviewPendingCents({ returnCents: 1_500, returnOffsetCents: 600, returnedAt: null })).toBe(900);
    expect(reviewPendingCents({ returnCents: 1_500, returnOffsetCents: 1_500, returnedAt: null })).toBe(0);
    expect(reviewPendingCents({ returnCents: 1_500, returnOffsetCents: 0, returnedAt: new Date() })).toBe(0);
  });

  it('lo que el banco devuelve baja primero lo que queda por transferir; solo el resto vuelve a la deuda', () => {
    expect(offsetAgainstReview(600, 1_500)).toEqual({ offsetCents: 600, revivedCents: 0 });
    expect(offsetAgainstReview(2_000, 1_500)).toEqual({ offsetCents: 1_500, revivedCents: 500 });
    // Ya transferido (nada pendiente): todo vuelve a la deuda, como un contracargo de siempre.
    expect(offsetAgainstReview(800, 0)).toEqual({ offsetCents: 0, revivedCents: 800 });
  });

  it('la alerta de cada transferencia lleva su propia clave', () => {
    expect(reviewReturnAlertKey(7)).toBe('CHARGEBACK_REVIEW_RETURN_PENDING:review:7');
  });
});

describe('lo que manda la consola', () => {
  it('la revisión solo admite sus dos resultados y una explicación sin datos personales', () => {
    expect(chargebackReviewSchema.safeParse({ outcome: 'IN_FAVOR', explanation: EXPLANATION }).success).toBe(true);
    expect(chargebackReviewSchema.safeParse({ outcome: 'UPHELD', explanation: EXPLANATION }).success).toBe(true);
    expect(chargebackReviewSchema.safeParse({ outcome: 'WON', explanation: EXPLANATION }).success).toBe(false);
    expect(chargebackReviewSchema.safeParse({ outcome: 'IN_FAVOR', explanation: 'Escribid a ana@ejemplo.es para más detalles del caso.' }).success).toBe(false);
    expect(chargebackReviewSchema.safeParse({ outcome: 'IN_FAVOR', explanation: EXPLANATION, organizationId: 'otra' }).success).toBe(false);
  });

  it('la transferencia lleva su referencia sencilla y lo que quedaba por devolver al hacerla', () => {
    for (const reference of ['TRF-2026-12-0042', 'REF.123', 'TRF-2026.12.09', 'KORUM CB-12 2026', 'KORUM S.L. 0042', '  TRF 7  ', 'CB12 transferencia revision', '4000123456789012', 'TRF 20261209 B', 'TRF-20261209-B', 'Devolucion CB 12 revision', 'TRF_2026_12_0042', 'TRF.20261209.B', 'TRF#2026#0042', 'KR-2026-000123', 'TRF 2026 12 09 0042']) {
      expect(reviewReturnSchema.safeParse({ reference, expectedPendingCents: 1_500 }).success, reference).toBe(true);
      expect(isValidReviewReturnReference(reference), reference).toBe(true);
    }
    // Nada que un programa de correo convierta en un enlace: ni con http, ni con www, ni un dominio suelto; tampoco «:» ni «/».
    for (const reference of ['bit.ly/abc', 'evil.com', 'pay.evil.com', 'korum-pago.es', 'https//evil.com', 'TRF-2026/12', 'REF:1', '   ']) {
      expect(reviewReturnSchema.safeParse({ reference, expectedPendingCents: 1_500 }).success, reference).toBe(false);
      expect(isValidReviewReturnReference(reference), reference).toBe(false);
    }
    // Ni datos personales que la entidad no debe recibir: un IBAN, un DNI o NIE, un móvil.
    for (const reference of ['ES91 2100 0418 4502 0005 1332', 'ES9121000418450200051332', '12345678Z', 'X1234567L', 'TRF 612 345 678', '712345678', '12345678-Z', 'Y 1234567 X', 'FR76 3000 6000 0112 3456 7890 189', 'ES91.2100.0418.4502.0005.1332', 'ES91_2100_0418_4502_0005_1332', 'TRF_ES91#2100#0418#4502#0005#1332', '612_345_678', '12345678.Z', '12345678_Z', 'X#1234567#L', 'ES91 - 2100 - 0418 - 4502 - 0005 - 1332', 'ES 91 2100 0418 4502 0005 1332', 'IBANES9121000418450200051332', '12.345.678-Z', '612 - 345 - 678', '34612345678', '+34 612 345 678', '0034 612345678']) {
      expect(reviewReturnSchema.safeParse({ reference, expectedPendingCents: 1_500 }).success, reference).toBe(false);
      expect(isValidReviewReturnReference(reference), reference).toBe(false);
    }
    expect(reviewReturnSchema.safeParse({ reference: 'https://banco.example/trf', expectedPendingCents: 1_500 }).success).toBe(false);
    expect(reviewReturnSchema.safeParse({ reference: 'www.banco.example', expectedPendingCents: 1_500 }).success).toBe(false);
    expect(reviewReturnSchema.safeParse({ reference: 'TRF-1', expectedPendingCents: 0 }).success).toBe(false);
    expect(reviewReturnSchema.safeParse({ reference: 'TRF-1', expectedPendingCents: 1.5 }).success).toBe(false);
    expect(reviewReturnSchema.safeParse({ reference: 'x'.repeat(65), expectedPendingCents: 100 }).success).toBe(false);
  });
});
