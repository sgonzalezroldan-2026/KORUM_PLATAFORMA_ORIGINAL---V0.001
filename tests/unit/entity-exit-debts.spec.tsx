import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTranslator } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalsNoticeProvider } from '@/components/panel/approvals-notice';
import { EntityExitSection, type ExitSectionState } from '@/components/panel/entity-exit-section';
import { EntityStandingBanner } from '@/components/panel/entity-standing-banner';
import { OrgStanding } from '@/components/admin/org-standing';
import { ToastProvider } from '@/components/ui/toast-provider';
import { exitBalanceIsClear, exitNeedsAcknowledgement, operationalPhase, requestExitSchema, suspensionPolicyOf, type ExitBalance } from '@/core/entity/standing-rules';
import { buildZeroBalanceCertificateLines, type ZeroBalanceCertificateData } from '@/core/entity/zero-balance-certificate';
import { renderEmail } from '@/services/email/render-email';
import { everyPage } from '@/services/entity/entity-lifecycle';
import type { OrgStandingView } from '@/services/admin/org-standing-data';
import type { EntityStandingView, ExitView } from '@/services/entity/standing-view';
import caMessages from '../../messages/ca.json';
import enMessages from '../../messages/en.json';
import esMessages from '../../messages/es.json';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * Sprint 5.20c3b · la baja con deuda o con contracargos abiertos (decisiones 197, 215, 216 y 217; QA-PAY28b): lo que cuenta como pendiente, la casilla que lo
 * reconoce, los avisos por email, el certificado de saldo cero, la sección «Dejar KORUM» y el aviso fijo del panel.
 */

vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string | { pathname: string; query?: Record<string, string>; hash?: string }; children: ReactNode; prefetch?: boolean }) => (
    <a href={typeof href === 'string' ? href : `${href.pathname}${href.query ? `?${new URLSearchParams(href.query).toString()}` : ''}${href.hash ? `#${href.hash}` : ''}`} {...props}>
      {children}
    </a>
  )
}));
const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const actions = { requestEntityExitAction: vi.fn(), cancelEntityExitAction: vi.fn() };
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/exit-actions', () => ({
  requestEntityExitAction: (...args: unknown[]) => actions.requestEntityExitAction(...args),
  cancelEntityExitAction: (...args: unknown[]) => actions.cancelEntityExitAction(...args)
}));
vi.mock('@/app/[locale]/(superadmin)/admin/entidades/actions', () => ({
  decideSuspendedFundsAction: vi.fn(),
  liftSuspensionAction: vi.fn(),
  releaseSuspendedFundAction: vi.fn(),
  suspendEntityAction: vi.fn(),
  announceClosureAction: vi.fn(),
  cancelClosureAction: vi.fn(),
  openBlockedCopyAction: vi.fn()
}));
// El aviso fijo es un componente de servidor: sus textos salen de los catálogos reales, sin la petición de Next.
vi.mock('next-intl/server', async () => {
  const { createTranslator: translator, createFormatter } = await import('next-intl');
  const catalogs = { es: (await import('../../messages/es.json')).default, ca: (await import('../../messages/ca.json')).default, en: (await import('../../messages/en.json')).default };
  return {
    getTranslations: async ({ locale, namespace }: { locale: 'es' | 'ca' | 'en'; namespace: string }) => translator({ locale, messages: catalogs[locale], namespace: namespace as never }),
    getFormatter: async ({ locale }: { locale: string }) => createFormatter({ locale, timeZone: 'Europe/Madrid' })
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

const plain = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const CLEAR: ExitBalance = { debtCents: 0, debts: 0, oldestDebtId: null, openCases: 0, openCaseCents: 0, paymentsInFlight: 0, chargesPending: 0 };

describe('lo que queda pendiente al irse (decisiones 197 y 216)', () => {
  it('la baja solo termina sin deudas, sin contracargos que se le puedan reclamar, sin un pago de deuda en marcha y sin cargos por nacer', () => {
    expect(exitBalanceIsClear(CLEAR)).toBe(true);
    expect(exitBalanceIsClear({ ...CLEAR, debtCents: 1, debts: 1 })).toBe(false);
    expect(exitBalanceIsClear({ ...CLEAR, openCases: 1, openCaseCents: 2_500 })).toBe(false);
    expect(exitBalanceIsClear({ ...CLEAR, paymentsInFlight: 1 })).toBe(false);
    // Un cargo por devoluciones que aún no ha nacido: ya se sabe que llegará, así que no está a 0 (ni se certifica).
    expect(exitBalanceIsClear({ ...CLEAR, chargesPending: 1 })).toBe(false);
    expect(exitNeedsAcknowledgement({ ...CLEAR, chargesPending: 1 })).toBe(false);
  });

  it('la casilla que lo reconoce solo hace falta con deuda o con contracargos abiertos; un pago que aún se confirma no la pide', () => {
    expect(exitNeedsAcknowledgement(CLEAR)).toBe(false);
    expect(exitNeedsAcknowledgement({ ...CLEAR, paymentsInFlight: 1 })).toBe(false);
    expect(exitNeedsAcknowledgement({ ...CLEAR, debtCents: 500, debts: 1 })).toBe(true);
    expect(exitNeedsAcknowledgement({ ...CLEAR, openCases: 2, openCaseCents: 4_000 })).toBe(true);
  });

  it('el formulario dice que se entiende y, si hace falta, que se reconoce con lo que enseñaba; lo que se debe lo calcula el servidor', () => {
    const ACK = { confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: 12_550, acknowledgedOpenCases: 1 };
    expect(requestExitSchema.safeParse({ confirm: true }).success).toBe(true);
    expect(requestExitSchema.safeParse(ACK).success).toBe(true);
    expect(requestExitSchema.safeParse({ ...ACK, acknowledgedDebtCents: 0, acknowledgedOpenCases: 1 }).success).toBe(true);
    // La casilla y las dos cifras van juntas o no va ninguna.
    expect(requestExitSchema.safeParse({ confirm: true, acknowledgeDebt: true }).success).toBe(false);
    expect(requestExitSchema.safeParse({ confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: 12_550 }).success).toBe(false);
    expect(requestExitSchema.safeParse({ confirm: true, acknowledgedDebtCents: 12_550, acknowledgedOpenCases: 1 }).success).toBe(false);
    expect(requestExitSchema.safeParse({ ...ACK, acknowledgeDebt: false }).success).toBe(false);
    expect(requestExitSchema.safeParse({ ...ACK, acknowledgedDebtCents: -1 }).success).toBe(false);
    expect(requestExitSchema.safeParse({ ...ACK, acknowledgedDebtCents: 12.5 }).success).toBe(false);
    expect(requestExitSchema.safeParse({ ...ACK, debtCents: 0 }).success).toBe(false);
  });

  it('el certificado de saldo cero es una consulta: se descarga también con la entidad suspendida', () => {
    expect(suspensionPolicyOf('entity.zero_balance_certificate')).toBe('READ');
  });
});

describe('avisos por email de la baja con deuda (org.standing)', () => {
  const organization = { name: 'AMPA Sol', legalName: 'AMPA CEIP Sol', slug: 'ampa-sol' };
  const render = (locale: 'es' | 'ca' | 'en', payload: Record<string, string>) =>
    renderEmail({ templateKey: 'org.standing', locale, payload: { occurredAt: '2026-12-06T10:00:00.000Z', ...payload }, createdAt: new Date('2026-12-06T10:00:00Z'), appUrl: 'https://korum.example', organization });

  it('la baja operativa dice lo que se debe, los contracargos abiertos y cómo pagar, en los tres idiomas y sin huecos', async () => {
    for (const locale of ['es', 'ca', 'en'] as const) {
      const email = await render(locale, { stage: 'EXIT_OPERATIONAL', debtCents: '12550', openCases: '2' });
      expect(`${email.subject} ${email.html}`).not.toMatch(/\{[a-zA-Z]+\}/);
      expect(email.subject).toContain('AMPA Sol');
      expect(email.html).toContain('/panel/ampa-sol');
    }
    const email = await render('es', { stage: 'EXIT_OPERATIONAL', debtCents: '12550', openCases: '2' });
    expect(plain(email.text)).toMatch(/125,50\s€/);
    expect(email.text).toContain('Baja operativa');
    expect(email.text).toContain('Podéis pagarlo desde Liquidaciones');
    expect(email.text).toContain('Un contracargo abierto termina cuando se resuelve la disputa');
    expect(email.text).toContain('sin plazo máximo');
  });

  it('la baja pedida con deuda recuerda lo reconocido; sin deuda no añade nada', async () => {
    const withDebt = await render('es', { stage: 'EXIT_REQUESTED', debtCents: '3000', openCases: '0' });
    expect(plain(withDebt.text)).toMatch(/30,00\s€/);
    expect(withDebt.text).toContain('la salida no termina hasta que la entidad no deba nada');
    expect(withDebt.text).not.toContain('Un contracargo abierto termina');
    const onlyCases = await render('es', { stage: 'EXIT_REQUESTED', openCases: '1' });
    expect(onlyCases.text).toContain('Un contracargo abierto termina');
    expect(onlyCases.text).not.toContain('Podéis pagarlo desde Liquidaciones');
    const clean = await render('es', { stage: 'EXIT_REQUESTED' });
    expect(clean.text).not.toContain('la salida no termina');
  });

  it('el aviso de los 30 días de descarga menciona el certificado de saldo cero', async () => {
    const email = await render('es', { stage: 'DOWNLOAD_WINDOW', downloadEndsAt: '2027-01-05T10:00:00.000Z' });
    expect(plain(email.text)).toContain('el certificado de que no debéis nada a KORUM');
  });
});

describe('certificado de saldo cero (decisión 217)', () => {
  const data: ZeroBalanceCertificateData = {
    issuerName: 'KORUM Plataforma S.L.',
    issuerTaxId: 'B00000000',
    entityName: 'AMPA Sol',
    legalName: 'Asociación de Familias del CEIP Sol',
    entityTaxId: 'G12345678',
    asOf: new Date('2026-12-06T09:30:00Z'),
    locale: 'es'
  };
  const catalogs = { es: esMessages, ca: caMessages, en: enMessages };
  const linesOf = (input: ZeroBalanceCertificateData) => {
    const t = createTranslator({ locale: input.locale, messages: catalogs[input.locale], namespace: 'panel.settings.exit.certificatePdf' });
    return buildZeroBalanceCertificateLines(input, (key, values) => t(key as never, values as never))
      .map((line) => line.text)
      .join('\n');
  };

  it('dice quién lo emite, a qué entidad, en qué fecha y hora, que no debe nada ni tiene contracargos abiertos, y que un cobro aún puede reclamarse', () => {
    const text = linesOf(data);
    expect(text).toContain('KORUM Plataforma S.L. (B00000000)');
    expect(text).toContain('Asociación de Familias del CEIP Sol (AMPA Sol)');
    expect(text).toContain('G12345678');
    expect(text).toContain('6 de diciembre de 2026');
    expect(text).toContain('10:30');
    expect(text).toMatch(/0,00\s€/);
    expect(text).toContain('contracargo');
    expect(text).toContain('punto 7.4');
    expect(text).not.toMatch(/\{\w+\}/);
  });

  it('sin NIF de la entidad no deja la línea vacía, y se compone en catalán e inglés', () => {
    expect(linesOf({ ...data, entityTaxId: null })).not.toContain('NIF:');
    for (const locale of ['ca', 'en'] as const) {
      const text = linesOf({ ...data, locale });
      expect(text).not.toMatch(/\{\w+\}/);
      expect(text).toContain('Asociación de Familias del CEIP Sol');
    }
  });
});

describe('sección «Dejar KORUM» con deuda (decisiones 197 y 216)', () => {
  const NONE: ExitSectionState = { status: 'NONE', origin: null, cancellable: false, downloadEndsLabel: null };
  const OWES = { debtLabel: '125,50 €', debtCents: 12_550, openCases: 1, inFlight: false, chargesPending: false, agreementReference: 'DE-7', needsAcknowledgement: true, pendingMoney: false };
  const view = (state: ExitSectionState) =>
    renderWithIntl(
      <ApprovalsNoticeProvider>
        <EntityExitSection orgSlug="ampa-sol" state={state} canAct email="ana@ampa-sol.es" />
      </ApprovalsNoticeProvider>
    );

  it('antes de pedirla enseña lo que se debe, cómo pagarlo y pedir un acuerdo, y exige la casilla que lo reconoce', async () => {
    actions.requestEntityExitAction.mockResolvedValue({ status: 'OK' });
    view({ ...NONE, balance: OWES });
    expect(screen.getByTestId('entity-exit-balance-debt')).toHaveTextContent('125,50 €');
    expect(screen.getByTestId('entity-exit-balance-cases')).toHaveTextContent('1 contracargo abierto');
    // Antes de pedirla no dice que ya se descuente todo: lo dice como lo que pasará si la piden.
    expect(screen.getByTestId('entity-exit-balance-waits')).toHaveTextContent('Si pedís la baja');
    expect(screen.getByTestId('entity-exit-balance-waits')).not.toHaveTextContent('Mientras tanto');
    expect(screen.getByTestId('entity-exit-balance-pay')).toHaveAttribute('href', '/panel/ampa-sol/liquidaciones#deudas');
    // El acuerdo llega al buzón prioritario ya con la deuda más antigua citada, como desde Liquidaciones.
    expect(screen.getByTestId('entity-exit-balance-agreement')).toHaveAttribute('href', '/panel/ampa-sol/soporte?acuerdo=DE-7#support-korum');
    expect(screen.queryByTestId('entity-exit-certificate')).toBeNull();
    await userEvent.click(screen.getByTestId('entity-exit-open'));
    expect(screen.getByTestId('entity-exit-debt-effect')).toHaveTextContent('no se perdona al salir');
    await userEvent.click(screen.getByTestId('entity-exit-confirm'));
    expect(screen.getByTestId('entity-exit-submit')).toBeDisabled();
    await userEvent.click(screen.getByTestId('entity-exit-acknowledge'));
    await userEvent.click(screen.getByTestId('entity-exit-submit'));
    // Con la casilla va lo que se enseñaba: el servidor comprueba que coincide con lo de ese momento.
    expect(actions.requestEntityExitAction).toHaveBeenCalledWith('ampa-sol', { confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: 12_550, acknowledgedOpenCases: 1 });
  });

  it('si lo enseñado ya no es lo de ahora, no la pide: lo dice y recarga lo pendiente para volver a marcar la casilla', async () => {
    actions.requestEntityExitAction.mockResolvedValue({ status: 'ERROR', reason: 'BALANCE_CHANGED' });
    refresh.mockClear();
    view({ ...NONE, balance: OWES });
    await userEvent.click(screen.getByTestId('entity-exit-open'));
    await userEvent.click(screen.getByTestId('entity-exit-confirm'));
    await userEvent.click(screen.getByTestId('entity-exit-acknowledge'));
    await userEvent.click(screen.getByTestId('entity-exit-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('ha cambiado mientras teníais la página abierta');
    expect(refresh).toHaveBeenCalled();
    // Las casillas valían para lo que se enseñaba: con lo nuevo hay que volver a marcarlas.
    expect(screen.getByTestId('entity-exit-acknowledge')).not.toBeChecked();
    expect(screen.getByTestId('entity-exit-confirm')).not.toBeChecked();
    expect(screen.getByTestId('entity-exit-submit')).toBeDisabled();
  });

  it('si la deuda cambió mientras tanto, lo dice y recarga lo pendiente; con una liquidación a medio firmar, explica por qué no se puede', async () => {
    actions.requestEntityExitAction.mockResolvedValueOnce({ status: 'ERROR', reason: 'DEBT_NOT_ACKNOWLEDGED' }).mockResolvedValueOnce({ status: 'ERROR', reason: 'PAYOUT_PENDING' });
    view({ ...NONE, balance: { debtLabel: null, debtCents: 0, openCases: 0, inFlight: false, chargesPending: false, agreementReference: null, needsAcknowledgement: false, pendingMoney: false } });
    // Sin baja y sin nada pendiente no hay nada que enseñar antes de pedirla.
    expect(screen.queryByTestId('entity-exit-balance')).toBeNull();
    await userEvent.click(screen.getByTestId('entity-exit-open'));
    await userEvent.click(screen.getByTestId('entity-exit-confirm'));
    await userEvent.click(screen.getByTestId('entity-exit-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('marcad la casilla que lo reconoce');
    expect(refresh).toHaveBeenCalled();
    // Tras recargar, la casilla se vuelve a marcar.
    await userEvent.click(screen.getByTestId('entity-exit-confirm'));
    await userEvent.click(screen.getByTestId('entity-exit-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('liquidación pendiente de firma');
  });

  it('en la baja operativa lo dice; ya a 0 y con la baja abierta ofrece el certificado de saldo cero', () => {
    const { unmount } = view({ status: 'WINDING_DOWN', origin: 'ENTITY', cancellable: true, downloadEndsLabel: null, operational: true, balance: OWES });
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('baja operativa');
    expect(screen.getByTestId('entity-exit-balance-waits')).toHaveTextContent('Mientras tanto, cada liquidación descuenta toda la deuda que quepa');
    expect(screen.getByTestId('entity-exit-balance')).toHaveAttribute('data-pending', 'true');
    expect(screen.getByText(/^Mientras quede algo pendiente, y después durante los plazos legales/)).toBeInTheDocument();
    unmount();
    view({ status: 'DOWNLOAD_WINDOW', origin: 'ENTITY', cancellable: false, downloadEndsLabel: '5 de enero de 2027', balance: { debtLabel: null, debtCents: 0, openCases: 0, inFlight: false, chargesPending: false, agreementReference: null, needsAcknowledgement: false, pendingMoney: false }, certificateHref: '/api/panel/saldo-cero?org=ampa-sol&lang=es' });
    expect(screen.getByTestId('entity-exit-balance')).toHaveTextContent('No debéis nada a KORUM');
    expect(screen.getByTestId('entity-exit-certificate')).toHaveAttribute('href', '/api/panel/saldo-cero?org=ampa-sol&lang=es');
    // Ya sin nada pendiente, el aviso de lo que se conserva no habla de lo pendiente.
    expect(screen.getByText(/^Durante los plazos legales \(de 4 a 6 años\)/)).toBeInTheDocument();
    expect(screen.queryByText(/^Mientras quede algo pendiente/)).toBeNull();
  });

  it('en la baja operativa ya a 0 no dice que espera a que no deba nada: dice que se le avisará al empezar los 30 días', () => {
    view({ status: 'WINDING_DOWN', origin: 'ENTITY', cancellable: true, downloadEndsLabel: null, operational: true, balance: { debtLabel: null, debtCents: 0, openCases: 0, inFlight: false, chargesPending: false, agreementReference: null, needsAcknowledgement: false, pendingMoney: false }, certificateHref: '/api/panel/saldo-cero?org=ampa-sol&lang=es' });
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('Ya no debéis nada a KORUM');
    expect(screen.getByTestId('entity-exit-current')).not.toHaveTextContent('espera a que no debáis nada');
    expect(screen.getByTestId('entity-exit-certificate')).toBeInTheDocument();
  });

  it('antes de pedirla, un pago de deuda en marcha o un cargo por nacer se dicen ya, sin hablar de la baja ni del certificado', () => {
    view({ ...NONE, balance: { debtLabel: null, debtCents: 0, openCases: 0, inFlight: true, chargesPending: true, agreementReference: null, needsAcknowledgement: false, pendingMoney: false } });
    expect(screen.getByTestId('entity-exit-balance')).toHaveTextContent('veréis aquí lo que quede pendiente');
    expect(screen.getByTestId('entity-exit-balance')).not.toHaveTextContent('la baja sigue sola');
    expect(screen.getByTestId('entity-exit-balance-charge')).toHaveTextContent('será una deuda con KORUM, que no se perdona al salir');
    expect(screen.getByTestId('entity-exit-balance-charge')).not.toHaveTextContent('certificado de saldo cero');
    expect(screen.getByTestId('entity-exit-balance')).not.toHaveTextContent('No debéis nada a KORUM');
    // Sin deuda ni contracargos no hace falta la casilla que lo reconoce.
    expect(screen.queryByTestId('entity-exit-acknowledge')).toBeNull();
  });

  it('con el cargo de unas devoluciones aún por nacer no dice «no debéis nada» y explica que queda por calcular', () => {
    view({ status: 'WINDING_DOWN', origin: 'ENTITY', cancellable: true, downloadEndsLabel: null, balance: { debtLabel: null, debtCents: 0, openCases: 0, inFlight: false, chargesPending: true, agreementReference: null, needsAcknowledgement: false, pendingMoney: false }, certificateHref: null });
    expect(screen.getByTestId('entity-exit-balance-charge')).toHaveTextContent('Queda por calcular el cargo');
    expect(screen.getByTestId('entity-exit-balance')).not.toHaveTextContent('No debéis nada a KORUM');
    expect(screen.queryByTestId('entity-exit-certificate')).toBeNull();
  });

  it('en la baja operativa sin deuda ni contracargos dice el motivo real de la espera, no «espera a que no debáis nada» (N89)', () => {
    const zero = { debtLabel: null, debtCents: 0, openCases: 0, inFlight: false, chargesPending: false, agreementReference: null, needsAcknowledgement: false, pendingMoney: false };
    const { unmount } = view({ status: 'WINDING_DOWN', origin: 'ENTITY', cancellable: true, downloadEndsLabel: null, operational: true, balance: { ...zero, inFlight: true }, certificateHref: null });
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('aún espera a que termine de moverse algo');
    expect(screen.getByTestId('entity-exit-current')).not.toHaveTextContent('espera a que no debáis nada');
    expect(screen.getByTestId('entity-exit-balance')).toHaveTextContent('pago a KORUM desde el panel (de una deuda, un servicio o una aportación) que aún se está confirmando o devolviendo');
    unmount();
    const second = view({ status: 'WINDING_DOWN', origin: 'KORUM_CLOSURE', cancellable: false, downloadEndsLabel: null, operational: true, balance: { ...zero, pendingMoney: true }, certificateHref: null });
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('el cierre aún espera');
    expect(screen.getByTestId('entity-exit-balance-money')).toHaveTextContent('dinero por mover a vuestro nombre');
    expect(screen.queryByTestId('entity-exit-certificate')).toBeNull();
    second.unmount();
    // A 0 y suspendida entera: los 30 días esperan a que KORUM levante la suspensión (decisión 104), y lo dice.
    view({ status: 'WINDING_DOWN', origin: 'ENTITY', cancellable: true, suspended: true, downloadEndsLabel: null, operational: true, balance: zero, certificateHref: '/api/panel/saldo-cero?org=ampa-sol&lang=es' });
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('la entidad sigue suspendida');
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('cuando KORUM levante la suspensión');
  });
});

describe('aviso fijo del panel durante la baja (decisiones 216 y 217)', () => {
  const exit = (overrides: Partial<ExitView>): ExitView => ({
    id: 1,
    origin: 'ENTITY',
    status: 'WINDING_DOWN',
    requestedAt: new Date('2026-11-01T10:00:00Z'),
    closureReason: null,
    closureShortNotice: null,
    closureEffectiveAt: null,
    downloadEndsAt: null,
    cancellable: true,
    operational: false,
    ...overrides
  });
  const standing = (exitView: ExitView, balance: ExitBalance, certificateAvailable = false, pendingMoney = false): EntityStandingView => ({ suspensions: [], entitySuspension: null, exit: exitView, hasOverdueDebt: false, balance, certificateAvailable, pendingMoney });
  const show = async (view: EntityStandingView) => renderWithIntl((await EntityStandingBanner({ locale: 'es', slug: 'ampa-sol', standing: view })) as never);

  it('en la baja operativa dice lo que se debe con su enlace para pagar y los contracargos abiertos', async () => {
    await show(standing(exit({ operational: true }), { debtCents: 12_550, debts: 2, oldestDebtId: 7, openCases: 1, openCaseCents: 2_500, paymentsInFlight: 0, chargesPending: 0 }));
    expect(screen.getByTestId('exit-banner-phase')).toHaveTextContent('baja operativa');
    expect(plain(screen.getByTestId('exit-banner-debt').textContent)).toMatch(/125,50\s€/);
    expect(screen.getByTestId('exit-banner-debt').querySelector('a')).toHaveAttribute('href', '/panel/ampa-sol/liquidaciones#deudas');
    expect(screen.getByTestId('exit-banner-cases')).toHaveTextContent('1');
    expect(screen.queryByTestId('exit-banner-certificate')).toBeNull();
  });

  it('en un cierre de KORUM la baja operativa se dice como cierre', async () => {
    await show(standing(exit({ origin: 'KORUM_CLOSURE', cancellable: false, operational: true }), { debtCents: 500, debts: 1, oldestDebtId: 8, openCases: 0, openCaseCents: 0, paymentsInFlight: 0, chargesPending: 0 }));
    expect(screen.getByTestId('exit-banner-phase')).toHaveTextContent('cierre');
  });

  it('en la baja operativa ya a 0 dice que se avisará al empezar los 30 días y ofrece el certificado', async () => {
    const { unmount } = await show(standing(exit({ operational: true }), CLEAR, true));
    expect(screen.getByTestId('exit-banner-phase')).toHaveTextContent('ya no debéis nada a KORUM');
    expect(screen.getByTestId('exit-banner-phase')).not.toHaveTextContent('espera a que no debáis nada');
    expect(screen.getByTestId('exit-banner-certificate')).toBeInTheDocument();
    unmount();
    await show(standing(exit({ origin: 'KORUM_CLOSURE', cancellable: false, operational: true }), CLEAR, true));
    expect(screen.getByTestId('exit-banner-phase')).toHaveTextContent('antes del cierre');
  });

  it('en los 30 días de descarga, a 0, ofrece el certificado; si algo nuevo queda pendiente, dice que el cierre espera', async () => {
    const download = exit({ status: 'DOWNLOAD_WINDOW', cancellable: false, downloadEndsAt: new Date('2027-01-05T10:00:00Z') });
    // El servidor dice si hay certificado (la misma regla que su ruta); el aviso solo lo enseña.
    const { unmount } = await show(standing(download, CLEAR, true));
    expect(screen.getByTestId('exit-banner-certificate')).toHaveAttribute('href', '/api/panel/saldo-cero?org=ampa-sol&lang=es');
    expect(screen.queryByTestId('exit-banner-held')).toBeNull();
    unmount();
    await show(standing(download, { ...CLEAR, openCases: 1, openCaseCents: 2_500 }));
    expect(screen.getByTestId('exit-banner-held')).toBeInTheDocument();
    expect(screen.queryByTestId('exit-banner-certificate')).toBeNull();
  });

  it('en los 30 días de descarga, un pago a KORUM desde el panel que aún se confirma o un cargo por calcular también hacen esperar al cierre', async () => {
    const download = exit({ status: 'DOWNLOAD_WINDOW', cancellable: false, downloadEndsAt: new Date('2027-01-05T10:00:00Z') });
    const { unmount } = await show(standing(download, { ...CLEAR, paymentsInFlight: 1 }));
    expect(screen.getByTestId('exit-banner-held')).toHaveTextContent('un pago a KORUM desde el panel que aún se confirma');
    expect(screen.queryByTestId('exit-banner-certificate')).toBeNull();
    unmount();
    await show(standing(download, { ...CLEAR, chargesPending: 1 }));
    expect(screen.getByTestId('exit-banner-held')).toHaveTextContent('un cargo por calcular');
  });

  it('dice por qué espera sin deuda: el pago que aún se confirma o se devuelve, el cargo por calcular o el dinero que aún se mueve (N89)', async () => {
    const { unmount } = await show(standing(exit({ operational: true }), { ...CLEAR, paymentsInFlight: 1 }));
    expect(screen.getByTestId('exit-banner-phase')).toHaveTextContent('aún espera a que termine de moverse algo');
    expect(screen.getByTestId('exit-banner-phase')).not.toHaveTextContent('espera a que no debáis nada');
    expect(screen.getByTestId('exit-banner-in-flight')).toHaveTextContent('falta devolver lo que sobró');
    unmount();
    const second = await show(standing(exit({ operational: true }), CLEAR, false, true));
    expect(screen.getByTestId('exit-banner-money')).toHaveTextContent('dinero por mover a vuestro nombre');
    expect(screen.queryByTestId('exit-banner-certificate')).toBeNull();
    second.unmount();
    // En los 30 días, el dinero que vuelve a entrar también hace esperar al cierre, y el aviso lo dice.
    const download = exit({ status: 'DOWNLOAD_WINDOW', cancellable: false, downloadEndsAt: new Date('2027-01-05T10:00:00Z') });
    const third = await show(standing(download, CLEAR, false, true));
    expect(screen.getByTestId('exit-banner-held')).toHaveTextContent('dinero que aún se mueve a vuestro nombre');
    expect(screen.getByTestId('exit-banner-money')).toBeInTheDocument();
    third.unmount();
    await show(standing(download, { ...CLEAR, paymentsInFlight: 1 }));
    expect(screen.getByTestId('exit-banner-held')).toHaveTextContent('que aún se confirma o se devuelve');
  });

  it('en la baja operativa ya a 0 con la entidad suspendida entera dice que los 30 días esperan a que se levante la suspensión (N89)', async () => {
    const suspension: EntityStandingView['suspensions'][number] = { id: 4, reason: 'KYB_DOCUMENTS', facts: 'Revisión de documentos.', hidesPublic: false, correctionDeadline: null, createdAt: new Date('2026-11-20T10:00:00Z'), initiative: null, fundsDecisions: [] };
    await show({ ...standing(exit({ operational: true }), CLEAR, true), suspensions: [suspension], entitySuspension: suspension });
    expect(screen.getByTestId('exit-banner-phase')).toHaveTextContent('la entidad sigue suspendida');
    expect(screen.getByTestId('exit-banner-phase')).not.toHaveTextContent('os avisaremos por email cuando empiecen');
  });
});

describe('ficha 360º durante la baja (decisión 216)', () => {
  const exit: NonNullable<OrgStandingView['exit']> = {
    id: 7,
    origin: 'ENTITY',
    status: 'WINDING_DOWN',
    requestedAt: '2026-12-01T10:00:00.000Z',
    closureEffectiveAt: null,
    downloadEndsAt: null,
    closureShortNotice: null,
    operational: true,
    held: false,
    clear: false,
    debtCents: 12_550,
    openCases: 1,
    paymentsInFlight: 0,
    chargesPending: 0,
    pendingMoney: false
  };
  const view = (value: NonNullable<OrgStandingView['exit']>) =>
    renderWithIntl(
      <ToastProvider>
        <OrgStanding organizationId="org-1" orgSlug="ampa-sol" standing={{ suspensions: [], exit: value, liveInitiatives: [], closedAt: null }} copyOpen={false} model182={null} />
      </ToastProvider>
    );

  it('en la baja operativa dice lo que se debe y que espera; ya a 0, que los 30 días empiezan en la próxima pasada', () => {
    const { unmount } = view(exit);
    expect(screen.getByTestId('standing-exit')).toHaveTextContent('espera a que la entidad no deba nada');
    expect(screen.getByTestId('standing-exit-debt')).toHaveTextContent('125,50');
    unmount();
    view({ ...exit, debtCents: 0, openCases: 0, clear: true });
    expect(screen.getByTestId('standing-exit')).toHaveTextContent('ya no queda nada pendiente');
    expect(screen.getByTestId('standing-exit')).not.toHaveTextContent('espera a que la entidad no deba nada');
    expect(screen.queryByTestId('standing-exit-debt')).toBeNull();
  });

  it('ya a 0 pero con la entidad suspendida, no promete los 30 días en la próxima pasada: esperan a que se levante la suspensión', () => {
    const suspension: OrgStandingView['suspensions'][number] = {
      id: 3,
      reason: 'OVERDUE_DEBT',
      facts: 'Deuda vencida sin pagar.',
      hidesPublic: false,
      correctionDeadline: null,
      createdAt: '2026-11-20T10:00:00.000Z',
      initiative: null,
      pendingFunds: [],
      decisions: [],
      fund: null
    };
    const clear = { ...exit, debtCents: 0, openCases: 0, clear: true };
    renderWithIntl(
      <ToastProvider>
        <OrgStanding organizationId="org-1" orgSlug="ampa-sol" standing={{ suspensions: [suspension], exit: clear, liveInitiatives: [], closedAt: null }} copyOpen={false} model182={null} />
      </ToastProvider>
    );
    expect(screen.getByTestId('standing-exit')).toHaveTextContent('sigue suspendida');
    expect(screen.getByTestId('standing-exit')).not.toHaveTextContent('próxima pasada');
  });

  it('sin deuda ni contracargos dice por qué espera la baja y que, si sigue así, se abre una alerta (N89)', () => {
    const { unmount } = view({ ...exit, debtCents: 0, openCases: 0, paymentsInFlight: 1, chargesPending: 1 });
    expect(screen.getByTestId('standing-exit')).toHaveTextContent('espera a que termine lo que se dice abajo');
    expect(screen.getByTestId('standing-exit')).not.toHaveTextContent('espera a que la entidad no deba nada');
    expect(screen.getByTestId('standing-exit-in-flight')).toBeInTheDocument();
    expect(screen.getByTestId('standing-exit-charge')).toBeInTheDocument();
    unmount();
    view({ ...exit, status: 'DOWNLOAD_WINDOW', operational: false, downloadEndsAt: '2027-01-05T10:00:00.000Z', debtCents: 0, openCases: 0, held: true, pendingMoney: true });
    expect(screen.getByTestId('standing-exit-held')).toHaveTextContent('ha vuelto a quedar dinero por mover');
    expect(screen.getByTestId('standing-exit-money')).toBeInTheDocument();
  });
});

describe('la tarea diaria recorre todas las bajas que esperan (decisión 216, sin plazo máximo)', () => {
  // 7 bajas: las impares esperan (no avanzan) y las pares avanzan. Con páginas de 2 no se queda en las primeras que esperan.
  const exits = Array.from({ length: 7 }, (_, index) => ({ id: index + 1 }));
  const read = vi.fn(async (afterId: number) => exits.filter((exit) => exit.id > afterId).slice(0, 2));

  it('salta las que esperan y para al llegar a su tope de bajas que avanzan', async () => {
    read.mockClear();
    const seen: number[] = [];
    await everyPage(read, 2, async (exit) => {
      seen.push(exit.id);
      return exit.id % 2 === 0;
    });
    // Mira la 1 (espera), la 2 (avanza), la 3 (espera) y la 4 (avanza): con 2 que avanzan, el resto, en la pasada siguiente.
    expect(seen).toEqual([1, 2, 3, 4]);
  });

  it('si ninguna avanza, las mira todas y termina en la última página', async () => {
    read.mockClear();
    const seen: number[] = [];
    await everyPage(read, 2, async (exit) => {
      seen.push(exit.id);
      return false;
    });
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(read).toHaveBeenLastCalledWith(6);
  });
});

describe('baja operativa · qué la hace esperar', () => {
  it('la deuda o los contracargos primero; sin ellos, lo que aún se mueve; a 0, la suspensión solo en una baja pedida por la entidad', () => {
    expect(operationalPhase({ needsAcknowledgement: true, clear: true, origin: 'ENTITY', entitySuspended: true })).toBe('OPERATIONAL');
    expect(operationalPhase({ needsAcknowledgement: false, clear: false, origin: 'ENTITY', entitySuspended: true })).toBe('OPERATIONAL_WAITING');
    expect(operationalPhase({ needsAcknowledgement: false, clear: true, origin: 'ENTITY', entitySuspended: true })).toBe('OPERATIONAL_CLEAR_SUSPENDED');
    expect(operationalPhase({ needsAcknowledgement: false, clear: true, origin: 'KORUM_CLOSURE', entitySuspended: true })).toBe('OPERATIONAL_CLEAR');
    expect(operationalPhase({ needsAcknowledgement: false, clear: true, origin: 'ENTITY', entitySuspended: false })).toBe('OPERATIONAL_CLEAR');
  });
});
