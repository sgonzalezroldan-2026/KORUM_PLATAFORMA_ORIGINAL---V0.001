import { screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { OpsAlerts } from '@/components/admin/ops-alerts';
import { ActivityFundHistory } from '@/components/panel/activity-fund-history';
import { CampaignPayoutHistory } from '@/components/panel/campaign-payout-history';
import { ToastProvider } from '@/components/ui/toast-provider';
import { SPLIT_WINDOW_DAYS } from '@/core/finance/campaign-window';
import { AUTO_DELIVERY_DAY, AUTO_DELIVERY_DAYS_BEFORE, AUTO_DELIVERY_RESERVED_MS, AUTO_DELIVERY_TIME_BUDGET_MS, autoDeliveryAt, autoDeliveryDueAt, autoDeliveryIsDue, autoDeliveryOrder, autoDeliveryStopAt, autoDeliveryThreshold } from '@/core/payouts/auto-delivery-rules';
import { buildFundReceiptLines } from '@/core/sponsors/activity-fund-receipt';
import type { ConsoleAlert } from '@/repositories/console.repository';
import type { FundPayoutView } from '@/services/panel/activity-fund-data';
import type { PayoutHistoryView } from '@/services/panel/campaign-payouts-data';
import ca from '../../messages/ca.json';
import en from '../../messages/en.json';
import es from '../../messages/es.json';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * Sprint 5.19a2 · Entrega automática (QA-PAY22): las reglas puras del día 85 y lo que ven la entidad y la consola. La parte que mueve dinero se prueba contra
 * PostgreSQL real en `tests/integration/auto-delivery.spec.ts`.
 */

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/fondo/actions', () => ({ requestFundPayoutAction: vi.fn(), requestFundSignatureAction: vi.fn(), cancelFundPayoutAction: vi.fn(), retryFundPayoutAction: vi.fn() }));
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/actions', () => ({ requestPayoutAction: vi.fn(), requestPayoutSignatureAction: vi.fn(), retryPayoutAction: vi.fn() }));
vi.mock('@/app/[locale]/(superadmin)/admin/actions', () => ({ resolveAlertAction: vi.fn(), requeueEmailsAction: vi.fn(), resolveStuckRefundAction: vi.fn(), resolveStuckInvoiceAction: vi.fn(), closeBlockedMoneyAlertAction: vi.fn() }));
vi.mock('@/components/account/reauth-dialog', () => ({ ReauthDialog: () => null }));
// Los componentes de servidor piden sus textos con `getTranslations`: aquí se resuelven con los catálogos reales, sin la petición de Next.
vi.mock('next-intl/server', async () => {
  const { createTranslator, createFormatter } = await import('next-intl');
  const catalogs = { es: (await import('../../messages/es.json')).default, ca: (await import('../../messages/ca.json')).default, en: (await import('../../messages/en.json')).default };
  return {
    getTranslations: async ({ locale, namespace }: { locale: 'es' | 'ca' | 'en'; namespace: string }) => createTranslator({ locale, messages: catalogs[locale], namespace: namespace as never }),
    getFormatter: async ({ locale }: { locale: string }) => createFormatter({ locale, timeZone: 'Europe/Madrid' })
  };
});

const DAY = 86_400_000;
const NOW = new Date('2026-12-10T06:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ');

describe('QA-PAY22 · cuándo toca la entrega automática', () => {
  it('el día 85 del cobro: cinco días antes de que venza la ventana de 90 de PAYCOMET', () => {
    expect(AUTO_DELIVERY_DAYS_BEFORE).toBe(5);
    expect(AUTO_DELIVERY_DAY).toBe(SPLIT_WINDOW_DAYS - 5);
    expect(AUTO_DELIVERY_DAY).toBe(85);
    expect(autoDeliveryAt(daysAgo(85)).getTime()).toBe(NOW.getTime());
    expect(autoDeliveryThreshold(NOW).getTime()).toBe(daysAgo(85).getTime());
  });

  it('se cuenta desde el cobro más antiguo del que queda algo por repartir, no desde el primero de la lista ni desde uno ya gastado', () => {
    const dueAt = autoDeliveryDueAt([
      { chargedAt: daysAgo(10), availableCents: 1_000 },
      { chargedAt: daysAgo(86), availableCents: 2_500 },
      // Más antiguo, pero ya repartido entero en otra liquidación: no adelanta nada.
      { chargedAt: daysAgo(89), availableCents: 0 },
      { chargedAt: daysAgo(40), availableCents: 700 }
    ]);
    expect(dueAt?.getTime()).toBe(daysAgo(1).getTime());
    expect(autoDeliveryIsDue(dueAt, NOW)).toBe(true);
    expect(autoDeliveryDueAt([])).toBeNull();
    expect(autoDeliveryDueAt([{ chargedAt: daysAgo(89), availableCents: 0 }])).toBeNull();
    expect(autoDeliveryIsDue(null, NOW)).toBe(false);
  });

  it('la base de datos mide los mismos días que la aplicación: si cambia uno, tiene que cambiar el otro', () => {
    const sql = readFileSync('prisma/migrations/20261218090000_auto_delivery/migration.sql', 'utf8');
    expect(sql.match(/INTERVAL '\d+ days'/g)).toEqual([`INTERVAL '${AUTO_DELIVERY_DAY} days'`, `INTERVAL '${AUTO_DELIVERY_DAY} days'`]);
  });

  it('justo en el día 85 ya toca; un instante antes, no', () => {
    const charge = [{ chargedAt: daysAgo(85), availableCents: 1 }];
    expect(autoDeliveryIsDue(autoDeliveryDueAt(charge), NOW)).toBe(true);
    expect(autoDeliveryIsDue(autoDeliveryDueAt(charge), new Date(NOW.getTime() - 1))).toBe(false);
  });

  it('un cobro que ya pasó sus 90 días sigue marcando el día: una entrega bloqueada no se «reinicia» con el cobro siguiente', () => {
    const dueAt = autoDeliveryDueAt([
      { chargedAt: daysAgo(93), availableCents: 1_000 },
      { chargedAt: daysAgo(20), availableCents: 1_000 }
    ]);
    expect(dueAt?.getTime()).toBe(daysAgo(8).getTime());
    expect(autoDeliveryIsDue(dueAt, NOW)).toBe(true);
  });
});

describe('QA-PAY22 · la pasada diaria no se tapona ni se queda sin tiempo', () => {
  const keyOf = (id: number) => `k:${id}`;
  const noHint = () => null;

  it('primero lo que no tiene alerta abierta; lo ya bloqueado va detrás, de lo que lleva más sin mirarse a lo que menos', () => {
    const open = [
      { dedupeKey: 'k:1', lastSeenAt: daysAgo(1), dueAt: daysAgo(1) },
      { dedupeKey: 'k:2', lastSeenAt: daysAgo(3), dueAt: daysAgo(2) },
      { dedupeKey: 'k:9', lastSeenAt: daysAgo(9), dueAt: null }
    ];
    expect(autoDeliveryOrder([1, 2, 3, 4], keyOf, noHint, open, NOW)).toEqual([3, 4, 2, 1]);
    // Doscientas bloqueadas para siempre (hace meses que les tocaba) con números más bajos no dejan sin tratar a la que llega después.
    const blocked = Array.from({ length: 200 }, (_, index) => index + 1);
    const queue = autoDeliveryOrder([...blocked, 201], keyOf, noHint, blocked.map((id) => ({ dedupeKey: keyOf(id), lastSeenAt: daysAgo(1), dueAt: daysAgo(60) })), NOW);
    expect(queue[0]).toBe(201);
    expect(queue).toHaveLength(201);
    expect(autoDeliveryOrder([], keyOf, noHint, open, NOW)).toEqual([]);
  });

  it('antes lo que antes vence: lo que ayer no dio tiempo a empezar va por delante de lo que llega hoy', () => {
    const dueOf = (id: number) => ({ 1: daysAgo(0), 2: daysAgo(2), 3: daysAgo(1), 4: null })[id] ?? null;
    expect(autoDeliveryOrder([1, 2, 3, 4], keyOf, dueOf, [], NOW)).toEqual([2, 3, 1, 4]);
  });

  it('lo bloqueado que está en sus últimos días (del 88 al 90) pasa delante de todo; antes del 88 y después del 90, no', () => {
    const open = [
      { dedupeKey: 'k:1', lastSeenAt: daysAgo(1), dueAt: daysAgo(2) },
      { dedupeKey: 'k:2', lastSeenAt: daysAgo(1), dueAt: daysAgo(3) },
      { dedupeKey: 'k:3', lastSeenAt: daysAgo(1), dueAt: daysAgo(4.5) },
      { dedupeKey: 'k:4', lastSeenAt: daysAgo(2), dueAt: daysAgo(6) }
    ];
    // 3 (día 89,5) y 2 (día 88) delante, la más apurada primero; después la nueva (5); al final la que ya perdió su plazo (4) y la que aún tiene margen (1).
    expect(autoDeliveryOrder([1, 2, 3, 4, 5], keyOf, () => daysAgo(0), open, NOW)).toEqual([3, 2, 5, 4, 1]);
    // Manda la fecha exacta de la alerta sobre la aproximación de la lista.
    expect(autoDeliveryOrder([2, 5], keyOf, () => daysAgo(0), open, NOW)).toEqual([2, 5]);
  });

  it('deja de empezar entregas a los tres minutos, o un minuto antes del límite de la función si llega antes', () => {
    const started = NOW.getTime();
    expect(autoDeliveryStopAt(started)).toBe(started + AUTO_DELIVERY_TIME_BUDGET_MS);
    expect(autoDeliveryStopAt(started, started + 300_000)).toBe(started + AUTO_DELIVERY_TIME_BUDGET_MS);
    expect(autoDeliveryStopAt(started, started + 100_000)).toBe(started + 100_000 - AUTO_DELIVERY_RESERVED_MS);
  });
});

describe('QA-PAY22 · justificante del Fondo de una entrega automática', () => {
  const translate = (messages: typeof es) => (key: string, values: Record<string, string> = {}) => {
    const template = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], messages.panel.fund.receipt) as string;
    return template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '');
  };
  const data = {
    reference: 'FA-9',
    entityName: 'AMPA CEIP Cervantes',
    legalName: 'Asociación de Madres y Padres del CEIP Cervantes',
    amountCents: 25_000,
    debtCollectedCents: 0,
    closedByDebt: false,
    purpose: null,
    automatic: true,
    requestedAt: NOW,
    executedAt: NOW,
    sponsors: [{ name: 'Papelería Nube', level: 'Categoría PLATA', amountCents: 25_000, chargedAt: daysAgo(85) }],
    signatures: [],
    generatedAt: NOW,
    locale: 'es' as const
  };

  it('dice que la ordenó la plataforma sin firmas ni destino escrito, y no enseña la sección del destino firmado', () => {
    const text = plain(buildFundReceiptLines(data, translate(es)).map((line) => line.text).join('\n')).replaceAll('\n', ' ');
    expect(text).toContain('se ha entregado a su cuenta de forma automática, sin firmas');
    expect(text).toContain('Ordenada por la plataforma el');
    expect(text).toContain('Ninguna: es una entrega automática');
    expect(text).not.toContain('destino firmado por la entidad');
    expect(text).not.toContain('con las firmas que exige la entidad');
    expect(text).toMatch(/Papelería Nube \(Categoría PLATA\): 250,00 €/);
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('en catalán y en inglés también, sin claves sin traducir', () => {
    for (const messages of [ca, en] as unknown as Array<typeof es>) {
      const text = buildFundReceiptLines({ ...data, locale: messages === (ca as unknown) ? 'ca' : 'en' }, translate(messages)).map((line) => line.text).join('\n');
      expect(text).not.toMatch(/undefined|\{\w+\}/);
      expect(text).toMatch(/automàtic|automatic/);
    }
  });
});

const fundPayout = (overrides: Partial<FundPayoutView> = {}): FundPayoutView => ({
  id: 9,
  reference: 'FA-9',
  amountCents: 25_000,
  debtCollectedCents: 0,
  netCents: 25_000,
  closedByDebt: false,
  purpose: null,
  automatic: true,
  status: 'EXECUTED',
  cancelReason: null,
  requestedBy: '',
  createdAt: NOW.toISOString(),
  executedAt: NOW.toISOString(),
  doneCents: 25_000,
  splits: [{ sponsor: 'Papelería Nube', level: 'PLATA', amountCents: 25_000, done: true }],
  ...overrides
});

const campaignPayout = (overrides: Partial<PayoutHistoryView> = {}): PayoutHistoryView => ({
  id: 12,
  reference: 'LQ-12',
  initiativeId: 7,
  title: 'Toldos para el patio',
  walletEscrowId: 'WLT-ESC-101',
  status: 'EXECUTED',
  destinationType: 'ORGANIZATION',
  beneficiaryName: 'AMPA Sol',
  ibanBank: null,
  ibanLast4: null,
  netPaidCents: 270_000,
  doneCents: 270_000,
  automatic: true,
  closedByCharge: false,
  closedByDebt: false,
  debtCollectedCents: 0,
  executedAt: NOW.toISOString(),
  underReview: false,
  photosMissing: false,
  korumInvoice: null,
  ...overrides
});

describe('QA-PAY22 · el panel marca la entrega automática', () => {
  it('historial del Fondo: la marca, el texto de lo que pasó en vez de un destino, y nunca «firmada»', async () => {
    renderWithIntl(
      await ActivityFundHistory({
        orgSlug: 'colegio-sol',
        locale: 'es',
        canAct: true,
        history: [fundPayout(), fundPayout({ id: 10, reference: 'FA-10', status: 'PROCESSING', executedAt: null, doneCents: 0 }), fundPayout({ id: 8, reference: 'FA-8', automatic: false, purpose: 'Material para las colonias', status: 'CANCELLED', cancelReason: 'AUTO_DELIVERY', requestedBy: 'Laura Pérez', executedAt: null })]
      })
    );
    expect(screen.getByTestId('fund-automatic-9')).toHaveTextContent('Entrega automática');
    expect(screen.getByTestId('fund-automatic-10')).toHaveTextContent('Entrega automática');
    expect(screen.queryByTestId('fund-automatic-8')).toBeNull();
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('sin firmas ni destino escrito');
    expect(rows[0]).toHaveTextContent('Enviada a vuestra cuenta');
    // En curso: «Enviando», no «Firmada · enviando»; en presente (aún no está entregado) y dice quién la ordenó.
    expect(rows[1]).toHaveTextContent('Enviando');
    expect(rows[1]).not.toHaveTextContent('Firmada');
    expect(rows[1]).toHaveTextContent('La plataforma está entregando todo lo disponible');
    expect(rows[0]).toHaveTextContent('La plataforma entregó todo lo disponible');
    expect(rows[1]).toHaveTextContent('Ordenada por la plataforma el');
    // La que esperaba firmas queda en el historial con su destino, como sustituida.
    expect(rows[2]).toHaveTextContent('Sustituida por la entrega automática');
    expect(rows[2]).toHaveTextContent('Material para las colonias');
    expect(rows[2]).toHaveTextContent('Pedida por Laura Pérez');
  });

  it('historial de liquidaciones de campaña: la marca y su explicación, solo en las automáticas', async () => {
    const view = await CampaignPayoutHistory({
      orgSlug: 'colegio-sol',
      locale: 'es',
      canAct: true,
      history: [campaignPayout(), campaignPayout({ id: 13, reference: 'LQ-13', initiativeId: 8, automatic: false }), campaignPayout({ id: 14, reference: 'LQ-14', initiativeId: 9, status: 'FAILED', executedAt: null, doneCents: 0 })]
    });
    renderWithIntl(view as never);
    expect(screen.getByTestId('payout-automatic-7')).toHaveTextContent('Entrega automática');
    expect(screen.getByTestId('payout-history-7')).toHaveTextContent('La entregó la plataforma, sin firmas');
    expect(screen.queryByTestId('payout-automatic-8')).toBeNull();
    expect(screen.getByTestId('payout-history-8')).not.toHaveTextContent('sin firmas');
    // Sin terminar de enviar: en presente, no «la entregó».
    expect(screen.getByTestId('payout-history-9')).toHaveTextContent('La plataforma la está entregando, sin firmas');
    expect(screen.getByTestId('payout-history-9')).not.toHaveTextContent('La entregó');
  });

  it('en catalán y en inglés la marca también tiene su texto', async () => {
    for (const [locale, word] of [['ca', 'Lliurament automàtic'], ['en', 'Automatic delivery']] as const) {
      const { unmount } = renderWithIntl((await CampaignPayoutHistory({ orgSlug: 'colegio-sol', locale, canAct: false, history: [campaignPayout()] })) as never, locale);
      expect(screen.getByTestId('payout-automatic-7')).toHaveTextContent(word);
      unmount();
    }
  });
});

const alert = (overrides: Partial<ConsoleAlert>): ConsoleAlert => ({
  id: 'alerta-1',
  type: 'AUTO_DELIVERY_BLOCKED',
  severity: 'CRITICAL',
  occurrences: 2,
  lastSeenAt: NOW,
  organization: { id: 'org_1', name: 'AMPA Sol' },
  kind: null,
  resolvableId: null,
  debtPayment: false,
  stuckRefund: null,
  heldRefundId: null,
  requeueTemplate: null,
  figures: null,
  autoDelivery: { initiativeId: 7, reason: 'KYB_NOT_VERIFIED', dueAt: '2026-12-09T06:00:00.000Z' },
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

describe('QA-PAY22 · la consola ve la entrega automática bloqueada como alerta crítica, con su motivo', () => {
  it('dice a qué le toca, qué la impide y desde cuándo; un motivo desconocido no enseña su código', async () => {
    const alerts = [
      alert({}),
      alert({ id: 'alerta-2', autoDelivery: { initiativeId: null, reason: 'ENTITY_SUSPENDED', dueAt: null } }),
      alert({ id: 'alerta-3', autoDelivery: { initiativeId: 9, reason: 'ALGO_NUEVO', dueAt: null } })
    ];
    renderWithIntl(<ToastProvider>{await OpsAlerts({ alerts, openTotal: 3, locale: 'es' })}</ToastProvider>);
    const details = screen.getAllByTestId('auto-delivery-detail').map((node) => plain(node.textContent));
    expect(details[0]).toContain('Campaña n.º 7 · Los documentos de la entidad no están verificados · le toca desde el 9 dic 2026');
    expect(details[0]).toContain('La tarea diaria lo reintenta sola');
    expect(details[1]).toContain('Fondo de actividades · La entidad o la campaña están suspendidas');
    expect(details[2]).toContain('Campaña n.º 9 · Otro motivo');
    expect(details[2]).not.toContain('ALGO_NUEVO');
    expect(screen.getAllByText(/Entrega automática bloqueada/)).toHaveLength(3);
    expect(screen.getAllByText('Crítica')).toHaveLength(3);
  });
});
