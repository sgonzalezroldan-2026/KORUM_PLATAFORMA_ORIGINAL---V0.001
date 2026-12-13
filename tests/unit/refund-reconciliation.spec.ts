import { describe, expect, it, vi } from 'vitest';
import { ordersInScope, reconcileRefunds, refundHistoryFrom, type LocalRefund } from '@/core/finance/refund-reconciliation';
import { listRefundsInChunks, REFUND_JOURNAL_PREFIXES } from '@/core/jobs/handlers/refund-split-checks';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { PaycometAdapter } from '@/services/payments/paycomet.adapter';
import { PaymentProviderError, type PaymentProvider, type PspRefund } from '@/services/payments/payment-provider';

/**
 * Sprint 5.11b (P18.7, QA-PAY16) · la conciliación de las devoluciones: lo que PAYCOMET dice haber devuelto frente a lo que KORUM tiene asentado, emparejado por
 * pedido e importe (un pedido puede tener varias devoluciones), con el mismo margen de horas que los cobros.
 */

const HOUR = 3_600_000;
const now = new Date('2026-12-13T12:00:00Z');
const from = new Date(now.getTime() - 48 * HOUR);
const options = { now, from, graceMs: 3 * HOUR };
const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * HOUR);
const psp = (order: string, amountCents: number, hoursAgo = 10): PspRefund => ({ order, amountCents, occurredAt: at(hoursAgo) });
const local = (order: string, amountCents: number, hoursAgo = 10): LocalRefund => ({ order, amountCents, occurredAt: at(hoursAgo), organizationId: 'org-1' });

const run = (window: PspRefund[], locals: LocalRefund[], history: PspRefund[] = []) => reconcileRefunds({ window, history }, locals, options);

describe('reconcileRefunds', () => {
  it('cada devolución con su asiento: nada que avisar, también con dos devoluciones del mismo pedido', () => {
    expect(run([psp('O1', 2_500), psp('O2', 25), psp('O2', 1_000)], [local('O1', 2_500), local('O2', 1_000), local('O2', 25)])).toEqual([]);
  });

  it('una devolución hecha dos veces: la segunda no tiene asiento y avisa (la red contra el doble reembolso)', () => {
    expect(run([psp('O1', 2_500, 20), psp('O1', 2_500, 10)], [local('O1', 2_500, 20)])).toEqual([{ kind: 'REFUND_MISSING_LOCALLY', order: 'O1', amountCents: 2_500, count: 1 }]);
  });

  it('la segunda devolución, días después de la primera, también avisa: la primera y su asiento salen de la historia del pedido', () => {
    expect(run([psp('O1', 2_500, 10)], [local('O1', 2_500, 130)], [psp('O1', 2_500, 130)])).toEqual([{ kind: 'REFUND_MISSING_LOCALLY', order: 'O1', amountCents: 2_500, count: 1 }]);
  });

  it('un asiento antiguo empareja con su devolución antigua; la de hoy, con el suyo', () => {
    expect(run([psp('O1', 2_500, 40)], [local('O1', 2_500, 130), local('O1', 2_500, 40)], [psp('O1', 2_500, 130)])).toEqual([]);
  });

  it('un asiento de devolución que PAYCOMET no tiene avisa, con la entidad', () => {
    expect(run([], [local('O9', 700)])).toEqual([{ kind: 'REFUND_MISSING_AT_PSP', order: 'O9', amountCents: 700, count: 1, organizationId: 'org-1' }]);
  });

  it('una devolución atascada resuelta a mano días después: su asiento de hoy empareja con la devolución de entonces', () => {
    expect(run([], [local('O1', 900, 10)], [psp('O1', 900, 100)])).toEqual([]);
  });

  it('el mismo pedido con otro importe no empareja: avisan los dos lados', () => {
    expect(run([psp('O1', 2_500)], [local('O1', 2_400)]).map((difference) => difference.kind).sort()).toEqual(['REFUND_MISSING_AT_PSP', 'REFUND_MISSING_LOCALLY']);
  });

  it('lo de las últimas 3 horas no se juzga, de ningún lado', () => {
    expect(run([psp('O1', 2_500, 2)], [local('O2', 300, 1)])).toEqual([]);
  });

  it('la historia de otros pedidos no cuenta', () => {
    expect(run([], [local('O1', 100, 10)], [psp('O2', 100, 100)])).toHaveLength(1);
  });
});

describe('ordersInScope y refundHistoryFrom', () => {
  const window = { from, now, lookbackMs: 14 * 24 * HOUR, oldestMs: 180 * 24 * HOUR };

  it('se comparan los pedidos con una devolución en la ventana, de PAYCOMET o de KORUM', () => {
    expect([...ordersInScope([psp('O1', 1)], [local('O2', 1, 10), local('O3', 1, 100)], from)].sort()).toEqual(['O1', 'O2']);
  });

  it('la historia empieza 14 días antes del asiento más antiguo de esos pedidos, sin pasar de 180 días', () => {
    const orders = new Set(['O1']);
    expect(refundHistoryFrom([local('O1', 1, 100), local('O9', 1, 5_000)], orders, window)).toEqual(at(100 + 14 * 24));
    expect(refundHistoryFrom([local('O1', 1, 10_000)], orders, window)).toEqual(at(180 * 24));
    expect(refundHistoryFrom([], new Set<string>(), window)).toBeNull();
  });
});

describe('adaptador y simulador: la consulta de devoluciones', () => {
  const credentials = { apiKey: 'key', merchantCode: 'M', terminal: '7', notificationPassword: 'p' };
  const operation = (overrides: Record<string, unknown> = {}) => ({ order: 'O1', amount: '2500', authCode: 'A1', timestamp: '20261104101500', state: 1, operationType: 2, ...overrides });

  it('pide solo devoluciones correctas de la ventana, una por devolución, aunque compartan pedido', async () => {
    const calls: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ errorCode: 0, operations: [operation(), operation({ amount: '25', timestamp: '20261104111500' }), operation({ order: 'O2', operationType: 1 }), operation({ order: 'O3', state: 0 })] }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await new PaycometAdapter('sandbox', credentials, fetchImpl).listRefunds({ from: new Date('2026-11-02T10:00:00Z'), to: new Date('2026-11-04T12:00:00Z') });
    expect(calls[0]).toMatchObject({ operations: [2], state: 1, fromDate: '20261102100000', toDate: '20261104120000' });
    expect(result).toEqual([
      { order: 'O1', amountCents: 2_500, occurredAt: new Date('2026-11-04T10:15:00Z') },
      { order: 'O1', amountCents: 25, occurredAt: new Date('2026-11-04T11:15:00Z') }
    ]);
  });

  it('el simulador recuerda las devoluciones que hace y las que se dan por hechas en su panel', async () => {
    const mock = new MockPaycometProvider({ secrets: { accountCode: 'K', terminal: '1', password: 'p' }, now: () => now });
    mock.registerCharge('O1', 2_500, at(30));
    await mock.refund({ order: 'O1', authCode: 'A', amountCents: 1_000, originalIp: '10.0.0.1' });
    mock.registerRefund('O1', 500, at(5));
    expect(await mock.listRefunds({ from, to: now })).toEqual([{ order: 'O1', amountCents: 1_000, occurredAt: now }, { order: 'O1', amountCents: 500, occurredAt: at(5) }]);
    mock.forgetRefunds('O1');
    expect(await mock.listRefunds({ from, to: now })).toEqual([]);
  });

  it('PAYCOMET busca por segundos: dos tramos contiguos no cuentan dos veces la devolución del segundo del corte', async () => {
    const boundary = new Date(Math.floor(at(2).getTime() / 1000) * 1000);
    const provider = {
      listRefunds: async ({ from: start, to: end }: { from: Date; to: Date }) => {
        if (end.getTime() - start.getTime() > 2 * HOUR) throw new PaymentProviderError('límite', 'SEARCH_TRUNCATED');
        // Como PAYCOMET: los extremos se redondean al segundo, así que los dos tramos ven la devolución del segundo del corte.
        const lo = Math.floor(start.getTime() / 1000) * 1000;
        const hi = Math.floor(end.getTime() / 1000) * 1000 + 999;
        return boundary.getTime() >= lo && boundary.getTime() <= hi ? [{ order: 'O1', amountCents: 100, occurredAt: boundary }] : [];
      }
    } as unknown as PaymentProvider;
    expect(await listRefundsInChunks(provider, new Date(boundary.getTime() - 2 * HOUR + 400), new Date(boundary.getTime() + 2 * HOUR + 400))).toHaveLength(1);
  });

  it('si la lista puede estar recortada se parte el rango, sin quitar devoluciones repetidas del mismo pedido', async () => {
    const provider = {
      listRefunds: async ({ from: start, to: end }: { from: Date; to: Date }) => {
        if (end.getTime() - start.getTime() > 2 * HOUR) throw new PaymentProviderError('límite', 'SEARCH_TRUNCATED');
        return [{ order: 'O1', amountCents: 100, occurredAt: start }, { order: 'O1', amountCents: 100, occurredAt: start }];
      }
    } as unknown as PaymentProvider;
    expect(await listRefundsInChunks(provider, at(4), now)).toHaveLength(4);
  });

  it('solo cuentan como devolución hecha los asientos de ejecución, nunca las aprobaciones ni el coste de devolver', () => {
    expect(REFUND_JOURNAL_PREFIXES.some((prefix) => 'payment:refund-approval:1'.startsWith(prefix) || 'payment:refund-fee:1'.startsWith(prefix) || 'payment:partial-refund-approval:1'.startsWith(prefix))).toBe(false);
  });
});
