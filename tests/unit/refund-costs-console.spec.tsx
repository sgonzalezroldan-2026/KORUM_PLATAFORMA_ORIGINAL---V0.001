import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { OpsAlerts } from '@/components/admin/ops-alerts';
import { PaycometFeeForm } from '@/components/admin/paycomet-fee-form';
import { RefundCostsPanel } from '@/components/admin/refund-costs';
import { RiskAlertsForm } from '@/components/admin/risk-alerts-form';
import { ToastProvider } from '@/components/ui/toast-provider';
import { summarizeRefundCosts } from '@/core/finance/refund-costs';
import { debtChargebackOf, type ConsoleAlert } from '@/repositories/console.repository';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * Sprint 5.20a3 · Lo que ve la consola: el coste por devolución y los avisos de riesgo en el motor de reglas (QA-PAY25, QA-PAY26), el coste de devolver en el
 * negocio (QA-FIN11) y las alertas nuevas (QA-PAY24). Lo que mueve dinero se prueba contra PostgreSQL real en `tests/integration/refund-costs.spec.ts`.
 */

const saveRefundFee = vi.fn();
const saveRisk = vi.fn();
vi.mock('@/app/[locale]/(superadmin)/admin/reglas/actions', () => ({
  saveChargebackFeeAction: vi.fn(),
  saveRefundFeeAction: (payload: unknown) => saveRefundFee(payload),
  saveRiskThresholdsAction: (payload: unknown) => saveRisk(payload)
}));
const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ refresh }),
  Link: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>
}));
vi.mock('@/app/[locale]/(superadmin)/admin/actions', () => ({ resolveAlertAction: vi.fn(), requeueEmailsAction: vi.fn(), resolveStuckRefundAction: vi.fn(), resolveStuckInvoiceAction: vi.fn(), closeBlockedMoneyAlertAction: vi.fn() }));
vi.mock('@/components/account/reauth-dialog', () => ({ ReauthDialog: () => null }));
vi.mock('next-intl/server', async () => {
  const { createTranslator, createFormatter } = await import('next-intl');
  const catalogs = { es: (await import('../../messages/es.json')).default, ca: (await import('../../messages/ca.json')).default, en: (await import('../../messages/en.json')).default };
  return {
    getTranslations: async ({ locale, namespace }: { locale: 'es' | 'ca' | 'en'; namespace: string }) => createTranslator({ locale, messages: catalogs[locale], namespace: namespace as never }),
    getFormatter: async ({ locale }: { locale: string }) => createFormatter({ locale, timeZone: 'Europe/Madrid' })
  };
});

const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ');
const DEFAULTS = { chargebackAlertBps: 100, chargebackAlertMin: 2, refundAlertBps: 1_000, refundAlertMin: 5 };

describe('QA-PAY25 · coste por devolución en el motor de reglas', () => {
  it('enseña el coste actual y guarda el nuevo con lo que se veía', async () => {
    saveRefundFee.mockResolvedValueOnce({ status: 'DONE' });
    renderWithIntl(
      <ToastProvider>
        <PaycometFeeForm kind="refund" currentCents={0} />
      </ToastProvider>
    );
    expect(screen.getByTestId('refund-fee-status')).toHaveTextContent('Ahora no se asienta ningún coste por devolución.');
    fireEvent.change(screen.getByTestId('refund-fee-input'), { target: { value: '0,35' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('refund-fee-save'));
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(saveRefundFee).toHaveBeenCalledWith({ feeCents: 35, expectedCents: 0 });
  });

  it('no envía un importe imposible', () => {
    renderWithIntl(
      <ToastProvider>
        <PaycometFeeForm kind="refund" currentCents={35} />
      </ToastProvider>
    );
    expect(plain(screen.getByTestId('refund-fee-status').textContent)).toContain('Ahora: 0,35 € por devolución.');
    fireEvent.change(screen.getByTestId('refund-fee-input'), { target: { value: '1500' } });
    fireEvent.click(screen.getByTestId('refund-fee-save'));
    expect(screen.getAllByRole('alert').map((node) => plain(node.textContent))).toContain('Escribe un importe entre 0 y 1.000,00 €, con dos decimales como mucho.');
    expect(saveRefundFee).not.toHaveBeenCalled();
  });
});

describe('QA-PAY26 · avisos de riesgo en el motor de reglas', () => {
  it('enseña los umbrales y guarda porcentajes en puntos básicos y mínimos enteros', async () => {
    saveRisk.mockResolvedValueOnce({ status: 'DONE' });
    renderWithIntl(
      <ToastProvider>
        <RiskAlertsForm current={DEFAULTS} />
      </ToastProvider>
    );
    const status = plain(screen.getByTestId('risk-alerts-status').textContent);
    expect(status).toContain('Contracargos: aviso desde el 1 % de los cobros, con al menos 2 contracargos.');
    expect(status).toContain('Devoluciones provocadas: aviso desde el 10 % de los cobros, con al menos 5 devoluciones.');
    fireEvent.change(screen.getByTestId('risk-alerts-chargebackAlertBps'), { target: { value: '0,75' } });
    fireEvent.change(screen.getByTestId('risk-alerts-refundAlertMin'), { target: { value: '8' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-alerts-save'));
    });
    await waitFor(() => expect(saveRisk).toHaveBeenCalled());
    expect(saveRisk).toHaveBeenCalledWith({ thresholds: { ...DEFAULTS, chargebackAlertBps: 75, refundAlertMin: 8 }, expected: DEFAULTS });
  });

  it('un porcentaje de 0 o un mínimo con decimales no se envían y dicen por qué', () => {
    renderWithIntl(
      <ToastProvider>
        <RiskAlertsForm current={DEFAULTS} />
      </ToastProvider>
    );
    fireEvent.change(screen.getByTestId('risk-alerts-refundAlertBps'), { target: { value: '0' } });
    fireEvent.change(screen.getByTestId('risk-alerts-chargebackAlertMin'), { target: { value: '2,5' } });
    fireEvent.click(screen.getByTestId('risk-alerts-save'));
    const errors = screen.getAllByRole('alert').map((node) => plain(node.textContent));
    expect(errors).toContain('Escribe un número entero entre 1 y 1000.');
    expect(errors.some((text) => text.startsWith('Escribe un porcentaje entre 0,01 y 100 %'))).toBe(true);
    expect(screen.getByTestId('risk-alerts-refundAlertBps')).toHaveAttribute('aria-invalid', 'true');
    expect(saveRisk).not.toHaveBeenCalled();
  });
});

const facts = { refundedGatewayCents: 1_200, refundLossesCents: 0, refundFeesCents: 300, recoveredFromEntitiesCents: 0, chargebackLossesCents: 2_680, chargebackFeesCents: 1_500, failedCampaigns: 2, failedCampaignsCostCents: 901, achievedCommissionCents: 10_000 };

describe('QA-FIN11 · coste de devoluciones y contracargos en el negocio', () => {
  it('enseña el coste, la campaña fallida media y que la comisión lo cubre', () => {
    renderWithIntl(<RefundCostsPanel costs={summarizeRefundCosts(facts)} />);
    expect(plain(screen.getByTestId('refund-costs-refunds').textContent)).toContain('15,00 €');
    expect(plain(screen.getByTestId('refund-costs-chargebacks').textContent)).toContain('41,80 €');
    expect(plain(screen.getByTestId('refund-costs-total').textContent)).toContain('56,80 €');
    expect(plain(screen.getByTestId('refund-costs-average').textContent)).toContain('4,51 €');
    expect(plain(screen.getByTestId('refund-costs-average').textContent)).toContain('Sobre 2 campañas con presupuesto');
    expect(screen.getByTestId('refund-costs-covered')).toBeTruthy();
    expect(screen.queryByTestId('refund-costs-uncovered')).toBeNull();
  });

  it('avisa de lo que la comisión no cubre; sin campañas fallidas lo dice con palabras', () => {
    renderWithIntl(<RefundCostsPanel costs={summarizeRefundCosts({ ...facts, failedCampaigns: 0, failedCampaignsCostCents: 0, achievedCommissionCents: 5_000 })} />);
    expect(plain(screen.getByTestId('refund-costs-uncovered').textContent)).toContain('La comisión no cubre este coste: faltan 6,80 €.');
    expect(screen.getByTestId('refund-costs-average')).toHaveTextContent('Aún no hay campañas fallidas');
  });

  it('también en catalán y en inglés', () => {
    const { unmount } = renderWithIntl(<RefundCostsPanel costs={summarizeRefundCosts(facts)} />, 'ca');
    expect(screen.getByTestId('refund-costs-covered')).toHaveTextContent('La comissió cobreix');
    unmount();
    renderWithIntl(<RefundCostsPanel costs={summarizeRefundCosts(facts)} />, 'en');
    expect(screen.getByTestId('refund-costs-covered')).toHaveTextContent('The commission covers');
  });
});

const alert = (overrides: Partial<ConsoleAlert>): ConsoleAlert => ({
  id: 'alerta-1',
  type: 'ENTITY_RISK_RATE',
  severity: 'WARNING',
  occurrences: 1,
  lastSeenAt: new Date('2026-12-10T06:00:00.000Z'),
  organization: { id: 'org_1', name: 'AMPA Sol' },
  kind: null,
  resolvableId: null,
  debtPayment: false,
  stuckRefund: null,
  heldRefundId: null,
  requeueTemplate: null,
  figures: null,
  autoDelivery: null,
  risk: null,
  stuckNotice: null,
  imageRequest: null,
  invoice: null,
  debtChargeback: null,
  suspendedForDebtOnly: false,
  verifactu: null,
  auditChain: null,
  ...overrides
});

describe('QA-PAY24 y QA-PAY26 · alertas nuevas en la consola', () => {
  it('el aviso de riesgo dice cuántos, de cuántos cobros y qué porcentaje; el aviso atascado, qué pedido', async () => {
    const alerts = [
      alert({ risk: { kind: 'CHARGEBACKS', count: 3, charges: 120, rateBps: 250, windowDays: 90 } }),
      alert({ id: 'alerta-2', risk: { kind: 'REFUNDS', count: 1, charges: 1, rateBps: 10_000, windowDays: 90 } }),
      alert({ id: 'alerta-3', type: 'PAYMENT_NOTICE_STUCK', severity: 'CRITICAL', organization: null, stuckNotice: { notice: 'REFUND', order: 'KD000123', receivedAt: '2026-12-08T10:00:00.000Z', amountCents: null } }),
      alert({ id: 'alerta-4', type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', kind: 'REFUNDS_PAYABLE_MISMATCH' })
    ];
    renderWithIntl(<ToastProvider>{await OpsAlerts({ alerts, openTotal: 4, locale: 'es' })}</ToastProvider>);
    const risks = screen.getAllByTestId('risk-detail').map((node) => plain(node.textContent));
    expect(risks[0]).toBe('3 contracargos en 120 cobros de los últimos 90 días (2,5 %).');
    expect(risks[1]).toBe('1 devolución provocada en 1 cobro de los últimos 90 días (100 %).');
    expect(screen.getAllByText(/Entidad con muchos contracargos o devoluciones/)).toHaveLength(2);
    expect(plain(screen.getByTestId('stuck-notice-detail').textContent)).toContain('Devolución del pedido KD000123 · recibido el 8 dic 2026');
    expect(screen.getByText(/Aviso de PAYCOMET sin procesar/)).toBeTruthy();
    expect(screen.getByText('Lo pendiente de devolver en el libro mayor no coincide con las devoluciones aprobadas y aún sin hacer')).toBeTruthy();
  });

  it('el contracargo de un pago de deuda dice si la devolución de lo que sobraba seguía en camino o si salió dos veces, con su importe, y si ese pago levantó una suspensión (Sprint 5.20c2) o llegó con la entidad ya cerrada (Sprint 5.20c3b, decisión 217)', async () => {
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: true, excessRefundedCents: 0 })).toEqual({ refund: { kind: 'REFUND_IN_FLIGHT' }, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: false, korumPayment: null });
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, excessRefundedAfterChargebackCents: 1_250 })).toEqual({ refund: { kind: 'REFUNDED_TWICE', amountCents: 1_250 }, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: false, korumPayment: null });
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, excessRefundedCents: 300, liftedSuspensions: [] })).toBeNull();
    // Lo que sobraba ya se había devuelto cuando el banco retiró el pago entero: salió dos veces y la consola lo dice (revisión extra del 5.20c4).
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, excessRefundedCents: 300, lostRefundCents: 300 })).toEqual({ refund: { kind: 'REFUNDED_BEFORE', amountCents: 300 }, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: false, korumPayment: null });
    expect(debtChargebackOf('KORUM_PAYMENT_CHARGEBACK', { purpose: 'SERVICE', appliedCents: 1_210, serviceId: 4, invoice: 'OUTSIDE' })?.korumPayment?.outcome).toBe('SERVICE_INVOICE_OUTSIDE');
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { excessRefundedAfterChargebackCents: -5 })).toBeNull();
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, liftedSuspensions: [7, 'x', -1, 1.5] })).toEqual({ refund: null, liftedSuspensions: 1, fullDeductionOff: false, entityClosed: false, korumPayment: null });
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, liftedSuspensions: [], fullDeductionOff: true, entityClosed: false, korumPayment: null })).toEqual({ refund: null, liftedSuspensions: 0, fullDeductionOff: true, entityClosed: false, korumPayment: null });
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, liftedSuspensions: [], entityClosed: true, korumPayment: null })).toEqual({ refund: null, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: true, korumPayment: null });
    expect(debtChargebackOf('ENTITY_DEBT_PAYMENT_CHARGEBACK', { refundInFlight: false, entityClosed: 'sí' })).toBeNull();
    expect(debtChargebackOf('REFUND_STUCK', { refundInFlight: true })).toBeNull();
    const alerts = [
      alert({ id: 'deuda-1', type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK', severity: 'CRITICAL', risk: null, debtChargeback: { refund: { kind: 'REFUND_IN_FLIGHT' }, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: false, korumPayment: null } }),
      alert({ id: 'deuda-2', type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK', severity: 'CRITICAL', risk: null, debtChargeback: { refund: { kind: 'REFUNDED_TWICE', amountCents: 1_250 }, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: false, korumPayment: null } }),
      alert({ id: 'deuda-3', type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK', severity: 'WARNING', risk: null, debtChargeback: { refund: null, liftedSuspensions: 1, fullDeductionOff: true, entityClosed: false, korumPayment: null } }),
      alert({ id: 'deuda-4', type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK', severity: 'CRITICAL', risk: null, debtChargeback: { refund: { kind: 'REFUND_IN_FLIGHT' }, liftedSuspensions: 2, fullDeductionOff: false, entityClosed: false, korumPayment: null } }),
      alert({ id: 'deuda-5', type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK', severity: 'CRITICAL', risk: null, debtChargeback: { refund: null, liftedSuspensions: 0, fullDeductionOff: false, entityClosed: true, korumPayment: null } })
    ];
    renderWithIntl(<ToastProvider>{await OpsAlerts({ alerts, openTotal: 5, locale: 'es' })}</ToastProvider>);
    const details = screen.getAllByTestId('debt-chargeback-detail').map((node) => plain(node.textContent));
    expect(details[0]).toContain('ya se había pedido a PAYCOMET devolver lo que sobraba');
    expect(details[1]).toBe('PAYCOMET devolvió lo que sobraba (12,50 €) después del contracargo: ese dinero salió dos veces y lo ha perdido KORUM (ya está en el libro mayor).');
    expect(details[2]).toBe('Este pago levantó sola una suspensión por deuda vencida y el contracargo no la vuelve a poner: si hace falta, se suspende de nuevo desde la ficha 360º de la entidad. Este pago quitó «Descontad toda la deuda» al saldarla y no vuelve sola: la entidad lo sabe por email y puede volver a pedirla.');
    expect(details[3]).toContain('ya se había pedido a PAYCOMET devolver lo que sobraba');
    expect(details[3]).toContain('Este pago levantó solas 2 suspensiones por deuda vencida y el contracargo no las vuelve a poner');
    expect(details[4]).toBe('La entidad ya estaba cerrada: la deuda no vuelve y lo que se había pagado lo pierde KORUM (ya está en el libro mayor). Si hubo engaño, se reclama fuera de la plataforma con la copia bloqueada.');
  });

  it('el contracargo de un pago a KORUM dice lo que de verdad deshizo: el ingreso y la factura, una rectificativa por emitir, ninguna factura o nada si no se aplicó; con la entidad cerrada, sin hablar de deudas (Sprint 5.20c4)', async () => {
    const outcome = (detail: Record<string, unknown>) => debtChargebackOf('KORUM_PAYMENT_CHARGEBACK', { purpose: 'SERVICE', serviceId: 3, ...detail })?.korumPayment?.outcome;
    expect(outcome({ appliedCents: 14_937, invoice: 'RECTIFIED' })).toBe('SERVICE');
    expect(outcome({ appliedCents: 14_937, invoice: 'PENDING' })).toBe('SERVICE_RECTIFY_PENDING');
    expect(outcome({ appliedCents: 14_937, invoice: 'NONE' })).toBe('SERVICE_NO_INVOICE');
    expect(outcome({ appliedCents: 0, invoice: 'NONE' })).toBe('SERVICE_NOT_APPLIED');
    // Sin cifras (alertas anteriores): lo de siempre.
    expect(outcome({})).toBe('SERVICE');
    expect(debtChargebackOf('KORUM_PAYMENT_CHARGEBACK', { purpose: 'VOLUNTARY', appliedCents: 0, entityClosed: true })?.korumPayment?.outcome).toBe('VOLUNTARY_NOT_APPLIED');
    const korum = (id: string, outcomeValue: 'SERVICE_NOT_APPLIED' | 'SERVICE_NO_INVOICE' | 'VOLUNTARY', entityClosed: boolean) =>
      alert({ id, type: 'KORUM_PAYMENT_CHARGEBACK', severity: 'WARNING', risk: null, debtChargeback: { refund: null, liftedSuspensions: 0, fullDeductionOff: false, entityClosed, korumPayment: { purpose: outcomeValue === 'VOLUNTARY' ? 'VOLUNTARY' : 'SERVICE', outcome: outcomeValue, serviceId: 3, serviceReopened: outcomeValue === 'SERVICE_NO_INVOICE' } } });
    renderWithIntl(<ToastProvider>{await OpsAlerts({ alerts: [korum('k-1', 'SERVICE_NOT_APPLIED', false), korum('k-2', 'SERVICE_NO_INVOICE', false), korum('k-3', 'VOLUNTARY', true)], openTotal: 3, locale: 'es' })}</ToastProvider>);
    const details = screen.getAllByTestId('debt-chargeback-detail').map((node) => plain(node.textContent));
    expect(details[0]).toContain('que no llegó a aplicarse');
    expect(details[0]).not.toContain('rectificativa');
    expect(details[0]).not.toContain('vuelve a estar pendiente');
    expect(details[1]).toContain('no se había llegado a emitir');
    expect(details[1]).toContain('vuelve a estar pendiente de pago');
    expect(details[2]).toContain('La entidad ya estaba cerrada: no recibe aviso');
    expect(details[2]).not.toContain('deuda');
  });
});

describe('Sprint 5.24b · imagen marcada como retirada sin cambiar ninguna (N153)', () => {
  const unchanged = (id: string, imageRequest: ConsoleAlert['imageRequest']) => alert({ id, type: 'IMAGE_REMOVAL_UNCHANGED', severity: 'WARNING', risk: null, imageRequest });

  it('dice qué petición comprobar; si el texto ya se borró lo dice, sin un «·» suelto', async () => {
    const alerts = [
      unchanged('img-1', { code: 'TCK-AAAAAA', subject: 'Foto del patio', message: 'Mi hija sale en la foto.' }),
      unchanged('img-2', { code: 'TCK-BBBBBB', subject: '', message: '' })
    ];
    renderWithIntl(<ToastProvider>{await OpsAlerts({ alerts, openTotal: 2, locale: 'es' })}</ToastProvider>);
    const [first, second] = screen.getAllByTestId('image-unchanged-detail').map((node) => node.textContent ?? '');
    expect(first).toBe('TCK-AAAAAA · Foto del patio\nMi hija sale en la foto.');
    expect(second).toBe('TCK-BBBBBB\nEl texto de la petición ya se ha borrado: revisad las imágenes publicadas de la entidad.');
  });
});
