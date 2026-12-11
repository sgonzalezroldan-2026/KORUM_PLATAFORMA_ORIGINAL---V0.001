import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import es from '../../messages/es.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgCategories } from '@/components/admin/org-categories';
import { OrgKybReview } from '@/components/admin/org-kyb-review';
import { OrgSeats } from '@/components/admin/org-seats';
import { OrgTariffsForm, parseTariffText, toInputText } from '@/components/admin/org-tariffs-form';
import { InitiativePopup } from '@/components/admin/initiative-popup';
import { SuspendForm } from '@/components/admin/org-standing-forms';
import { RequeueEmailsButton } from '@/components/admin/alert-actions';
import { ToastProvider } from '@/components/ui/toast-provider';
import type { TariffValues } from '@/core/admin/org-360-rules';
import { buildBiInitiativeRow } from '@/core/finance/bi-aggregate';
import { LOCALES, type Locale } from '@/i18n/routing';
import type { InitiativePopupView } from '@/services/admin/initiative-popup';
import type { Org360View } from '@/services/admin/org-360-data';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string | { pathname: string }; children: ReactNode; prefetch?: boolean }) => (
    <a href={typeof href === 'string' ? href : href.pathname} {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({ refresh: vi.fn() })
}));
const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const entityActions = { reviewKybAction: vi.fn(), releaseCifAction: vi.fn(), saveTariffsAction: vi.fn(), setCategoryRuleAction: vi.fn(), addCategoryAction: vi.fn(), suspendEntityAction: vi.fn() };
vi.mock('@/app/[locale]/(superadmin)/admin/entidades/actions', () => ({
  reviewKybAction: (...args: unknown[]) => entityActions.reviewKybAction(...args),
  releaseCifAction: (...args: unknown[]) => entityActions.releaseCifAction(...args),
  saveTariffsAction: (...args: unknown[]) => entityActions.saveTariffsAction(...args),
  setCategoryRuleAction: (...args: unknown[]) => entityActions.setCategoryRuleAction(...args),
  addCategoryAction: (...args: unknown[]) => entityActions.addCategoryAction(...args),
  suspendEntityAction: (...args: unknown[]) => entityActions.suspendEntityAction(...args),
  announceClosureAction: vi.fn(),
  cancelClosureAction: vi.fn(),
  openBlockedCopyAction: vi.fn()
}));
const consoleActions = { requeueEmailsAction: vi.fn(), loadInitiativePopupAction: vi.fn(), setSelfBoostAction: vi.fn(), fixTariffAction: vi.fn(), resolveAlertAction: vi.fn(), resolveStuckAction: vi.fn(), setGatewayCoverAction: vi.fn() };
vi.mock('@/app/[locale]/(superadmin)/admin/actions', () => ({
  requeueEmailsAction: (...args: unknown[]) => consoleActions.requeueEmailsAction(...args),
  loadInitiativePopupAction: (...args: unknown[]) => consoleActions.loadInitiativePopupAction(...args),
  setSelfBoostAction: (...args: unknown[]) => consoleActions.setSelfBoostAction(...args),
  fixTariffAction: (...args: unknown[]) => consoleActions.fixTariffAction(...args),
  setGatewayCoverAction: (...args: unknown[]) => consoleActions.setGatewayCoverAction(...args),
  resolveAlertAction: (...args: unknown[]) => consoleActions.resolveAlertAction(...args),
  resolveStuckAction: (...args: unknown[]) => consoleActions.resolveStuckAction(...args)
}));

/** Una clave de traducción sin resolver no rompe el render en las pruebas (next-intl pinta la clave y avisa por consola): se vigila aquí, porque la E2E lo detectó tarde. */
let consoleErrors: { mock: { calls: unknown[][] } };
beforeEach(() => {
  consoleErrors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  const missing = consoleErrors.mock.calls.map((call: unknown[]) => String(call[0])).filter((message: string) => message.includes('MISSING_MESSAGE'));
  expect(missing).toEqual([]);
  vi.clearAllMocks();
});

const GLOBAL: TariffValues = { exemptLimitCents: 100_000, t1Bps: 500, t2Bps: 400, t3Bps: 300, sponsorFeeBps: 1_500, sponsorDonationFeeBps: 1_500, fullIntegrityCheckCents: 180, ticketFeeFixedCents: 45, ticketFeeBps: 200, voucherFeeFixedCents: 45, voucherFeeBps: 200, maintActive: false, maintPerInitCents: 4_900, maintAnnualCapCents: 14_700, exemptCapPerCampaignCents: 150_000, exemptCapPerCampaignBps: 5_000 };
const GATEWAY = { pctBps: 100, fixedCents: 9 };
const withToasts = (node: ReactNode) => <ToastProvider>{node}</ToastProvider>;
const renderAll = (node: ReactNode, locale: Locale = 'es') => renderWithIntl(withToasts(node), locale);

describe('QA-A03 · tarifas individuales (formulario)', () => {
  it('toInputText y parseTariffText son inversas y estrictas: sin decimales de más, sin negativos, sin texto', () => {
    expect(toInputText(4_900, ',')).toBe('49');
    expect(toInputText(180, ',')).toBe('1,80');
    expect(toInputText(180, '.')).toBe('1.80');
    expect(toInputText(5, ',')).toBe('0,05');
    expect(parseTariffText('1,80', 'es', 100_000)).toBe(180);
    expect(parseTariffText('1.80', 'en', 100_000)).toBe(180);
    expect(parseTariffText('5 %', 'es', 10_000)).toBe(500);
    expect(parseTariffText('1.234,50', 'es', 1_000_000)).toBe(123_450);
    expect(parseTariffText('4,567', 'es', 10_000)).toBeNull();
    expect(parseTariffText('-1', 'es', 10_000)).toBeNull();
    expect(parseTariffText('abc', 'es', 10_000)).toBeNull();
    expect(parseTariffText('', 'es', 10_000)).toBeNull();
    expect(parseTariffText('101', 'es', 10_000)).toBeNull();
  });

  it('con las tarifas globales los campos se ven, bloqueados, y guardar vuelve a las globales', async () => {
    entityActions.saveTariffsAction.mockResolvedValue({ status: 'DONE' });
    renderAll(<OrgTariffsForm organizationId="CERVANTES" customRules={false} tariffs={GLOBAL} globalTariffs={GLOBAL} gateway={GATEWAY} />);
    const field = screen.getByLabelText(/Tramo 1/);
    expect(field).toBeDisabled();
    expect((field as HTMLInputElement).value).toBe('5');
    expect(screen.getByTestId('tariffs-mode')).toHaveTextContent('valores globales');
    await userEvent.click(screen.getByTestId('tariffs-save'));
    await waitFor(() => expect(entityActions.saveTariffsAction).toHaveBeenCalledWith({ organizationId: 'CERVANTES', tariffs: { customRules: false } }));
  });

  it('encendida la tarifa propia, guarda enteros en céntimos y puntos básicos', async () => {
    entityActions.saveTariffsAction.mockResolvedValue({ status: 'DONE' });
    renderAll(<OrgTariffsForm organizationId="CERVANTES" customRules={false} tariffs={GLOBAL} globalTariffs={GLOBAL} gateway={GATEWAY} />);
    await userEvent.click(screen.getByTestId('tariffs-custom'));
    const t1 = screen.getByLabelText(/Tramo 1/);
    expect(t1).toBeEnabled();
    fireEvent.change(t1, { target: { value: '5,5' } });
    fireEvent.change(screen.getByLabelText(/Gastos de gestión digital fijos/), { target: { value: '0,50' } });
    await userEvent.click(screen.getByTestId('tariffs-save'));
    await waitFor(() => expect(entityActions.saveTariffsAction).toHaveBeenCalledTimes(1));
    const payload = entityActions.saveTariffsAction.mock.calls[0]![0] as { tariffs: Record<string, unknown> };
    expect(payload.tariffs).toMatchObject({ customRules: true, t1Bps: 550, ticketFeeFixedCents: 50, exemptLimitCents: 100_000, maintActive: false });
    // Todo lo que viaja son enteros.
    for (const value of Object.values(payload.tariffs)) if (typeof value === 'number') expect(Number.isInteger(value)).toBe(true);
  });

  it('un valor imposible marca su campo, lo anuncia y no llama al servidor', async () => {
    renderAll(<OrgTariffsForm organizationId="CERVANTES" customRules tariffs={GLOBAL} globalTariffs={GLOBAL} gateway={GATEWAY} />);
    const t2 = screen.getByLabelText(/Tramo 2/);
    fireEvent.change(t2, { target: { value: '4,567' } });
    await userEvent.click(screen.getByTestId('tariffs-save'));
    expect(entityActions.saveTariffsAction).not.toHaveBeenCalled();
    expect(t2).toHaveAttribute('aria-invalid', 'true');
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((alert) => alert.textContent?.includes('positivo'))).toBe(true);
  });

  it('si caducó el segundo factor lo dice y enlaza a verificar otra vez', async () => {
    entityActions.saveTariffsAction.mockResolvedValue({ status: 'REAUTH_REQUIRED' });
    renderAll(<OrgTariffsForm organizationId="CERVANTES" customRules tariffs={GLOBAL} globalTariffs={GLOBAL} gateway={GATEWAY} />);
    await userEvent.click(screen.getByTestId('tariffs-save'));
    expect(await screen.findByTestId('entity-outcome')).toHaveTextContent('código de verificación');
    expect(screen.getByRole('link', { name: /verificar mi identidad/i })).toHaveAttribute('href', expect.stringContaining('/acceso/doble-factor'));
  });
});

const ORG: Org360View['organization'] = {
  id: 'SOL',
  slug: 'colegio-sol',
  name: 'Colegio Sol',
  legalName: 'AFA Colegio Sol',
  legalForm: 'PARENTS_ASSOCIATION',
  vertical: 'SCHOOL',
  province: 'Madrid',
  city: null,
  postalCode: null,
  fiscalAddress: null,
  cif: 'G08451296',
  ibanHint: 'ES•• •••• 1332',
  walletId: 'WLT-ORG-SOL',
  splitConfigured: false,
  kybStatus: 'SUBMITTED',
  kybSubmittedAt: '2026-11-05T10:00:00.000Z',
  kybReviewedAt: null,
  kybReviewNote: null,
  ley49: true,
  ley49VerifiedAt: null,
  medalRank: 0,
  completedThisYear: 0,
  completedHistorical: 0,
  activeSponsorsCount: 0,
  historicalSponsorsCount: 0,
  archived: false,
  signatureMode: 'DOUBLE'
};
const ALL_DOCS: Org360View['documents'] = ['TAX_ID_CARD', 'STATUTES', 'REPRESENTATIVE_ID', 'ACCOUNT_OWNERSHIP', 'LEY49_ACCREDITATION'].map((kind, index) => ({ id: index + 1, kind, createdAt: '2026-11-05T09:00:00.000Z' }));

describe('QA-A03 · revisión del KYB (formulario)', () => {
  it('lista los documentos con su enlace de apertura (con la entidad en la dirección) y avisa de lo que falta', () => {
    renderAll(<OrgKybReview organization={ORG} documents={ALL_DOCS.slice(0, 3)} />);
    const list = screen.getByTestId('kyb-documents');
    const links = within(list).getAllByRole('link');
    expect(links[0]).toHaveAttribute('href', '/api/panel/documentos/1?orgSlug=colegio-sol');
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(within(list).getAllByText('Falta').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('kyb-review-form')).toHaveTextContent('Faltan documentos');
    // Faltando documentos no se puede verificar.
    expect(screen.getByTestId('kyb-submit')).toBeDisabled();
  });

  it('verificar con todo presente: la Ley 49/2002 no va marcada de antemano; al acreditarla y escribir el identificador de la cuenta destino, se envían', async () => {
    entityActions.reviewKybAction.mockResolvedValue({ status: 'DONE', detail: 'VERIFIED' });
    renderAll(<OrgKybReview organization={ORG} documents={ALL_DOCS} />);
    expect(screen.getByRole('checkbox', { name: /acredita el régimen/i })).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: /acredita el régimen/i }));
    fireEvent.change(screen.getByLabelText(/Identificador de la cuenta destino/), { target: { value: ' mock-split-sol ' } });
    await userEvent.click(screen.getByTestId('kyb-submit'));
    await waitFor(() => expect(entityActions.reviewKybAction).toHaveBeenCalledWith({ organizationId: 'SOL', review: { decision: 'VERIFIED', ley49Accredited: true, paycometSplitId: 'mock-split-sol' } }));
  });

  it('devolver exige una nota sin datos personales: la corta y la que lleva un email se rechazan antes de enviar', async () => {
    entityActions.reviewKybAction.mockResolvedValue({ status: 'DONE', detail: 'REJECTED' });
    renderAll(<OrgKybReview organization={ORG} documents={ALL_DOCS.slice(0, 4)} />);
    await userEvent.click(screen.getByRole('radio', { name: /Devolver los documentos/ }));
    const note = screen.getByTestId('kyb-note');
    fireEvent.change(note, { target: { value: 'corta' } });
    await userEvent.click(screen.getByTestId('kyb-submit'));
    expect(entityActions.reviewKybAction).not.toHaveBeenCalled();
    expect(await screen.findByText(/al menos 10 caracteres/)).toBeInTheDocument();
    fireEvent.change(note, { target: { value: 'Escribid a afa@sol.example con el acta' } });
    await userEvent.click(screen.getByTestId('kyb-submit'));
    expect(entityActions.reviewKybAction).not.toHaveBeenCalled();
    expect(await screen.findByText(/dato personal/)).toBeInTheDocument();
    fireEvent.change(note, { target: { value: 'Falta la página con la firma del acta fundacional' } });
    await userEvent.click(screen.getByRole('checkbox', { name: /Liberar también el CIF/ }));
    await userEvent.click(screen.getByTestId('kyb-submit'));
    await waitFor(() => expect(entityActions.reviewKybAction).toHaveBeenCalledWith({ organizationId: 'SOL', review: { decision: 'REJECTED', note: 'Falta la página con la firma del acta fundacional', releaseCif: true } }));
  });

  it('sin documentos en revisión no hay formulario de decisión; una devuelta enseña la nota; el CIF se puede liberar hasta verificar', async () => {
    entityActions.releaseCifAction.mockResolvedValue({ status: 'DONE' });
    const { unmount } = renderAll(<OrgKybReview organization={{ ...ORG, kybStatus: 'REJECTED', kybReviewNote: 'Falta la firma del acta' }} documents={ALL_DOCS} />);
    expect(screen.queryByTestId('kyb-review-form')).not.toBeInTheDocument();
    expect(screen.getByText(/Falta la firma del acta/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('release-cif'));
    // Quitar el CIF pide confirmación: hasta confirmar no se llama al servidor.
    expect(entityActions.releaseCifAction).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: /Confirma/ })).toHaveTextContent('G08451296');
    await userEvent.click(screen.getByTestId('release-cif-confirm'));
    await waitFor(() => expect(entityActions.releaseCifAction).toHaveBeenCalledWith({ organizationId: 'SOL' }));
    unmount();
    renderAll(<OrgKybReview organization={{ ...ORG, kybStatus: 'VERIFIED' }} documents={ALL_DOCS} />);
    expect(screen.queryByTestId('release-cif')).not.toBeInTheDocument();
  });

  it.each(LOCALES)('el estado y la decisión salen en %s', (locale) => {
    renderAll(<OrgKybReview organization={ORG} documents={ALL_DOCS} />, locale);
    expect(screen.getByTestId('kyb-status')).toHaveAttribute('data-status', 'SUBMITTED');
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByTestId('kyb-submit').textContent?.length).toBeGreaterThan(5);
  });
});

describe('Sprint 5.2 · firmas de la entidad y categorías', () => {
  const seats: Org360View['seats'] = [
    { id: 1, role: 'DIRECTOR', roleLabel: 'Dirección del centro', name: 'Ana Ruiz', maskedEmail: 'an•••@sol.example', twoFactor: true, since: '2026-09-01T10:00:00.000Z' },
    { id: 2, role: 'COSIGNER', roleLabel: 'Presidencia del AMPA', name: 'Luis Gil', maskedEmail: 'lu•••@sol.example', twoFactor: false, since: '2026-11-13T10:00:00.000Z' }
  ];

  it('la consola solo consulta quién firma y cuántas firmas exige la entidad: sin botones de baja ni de confirmación, y el email sale a medias', () => {
    renderAll(<OrgSeats seats={seats} handover={null} signatureMode="DOUBLE" />);
    expect(screen.getByTestId('signature-mode')).toHaveAttribute('data-mode', 'DOUBLE');
    expect(screen.getByTestId('signature-mode')).toHaveTextContent('Doble firma');
    expect(screen.getAllByTestId('seat-since')).toHaveLength(2);
    expect(screen.getByText(/an•••@sol.example/)).toBeInTheDocument();
    expect(screen.queryByText(/@sol.example$/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/KORUM no da de baja ni confirma puestos/)).toBeInTheDocument();
  });

  it.each(LOCALES)('la firma única de la entidad se enseña con texto en %s', (locale) => {
    renderAll(<OrgSeats seats={[seats[0]!]} handover={null} signatureMode="SINGLE" />, locale);
    expect(screen.getByTestId('signature-mode')).toHaveAttribute('data-mode', 'SINGLE');
    expect(screen.getByTestId('signature-mode').textContent?.length).toBeGreaterThan(10);
  });

  it('un relevo caducado se explica con texto y sin acciones para el Super-Admin', () => {
    renderAll(<OrgSeats seats={seats} handover={{ id: 'h1', role: 'COSIGNER', expiresAt: '2026-11-01T10:00:00.000Z', expired: true }} signatureMode="DOUBLE" />);
    expect(screen.getByTestId('handover-state')).toHaveAttribute('data-expired', 'true');
    expect(screen.getByTestId('handover-state')).toHaveTextContent('Caducó');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('cambiar la regla de una categoría y crear una propia llaman al servidor con lo que se ve', async () => {
    entityActions.setCategoryRuleAction.mockResolvedValue({ status: 'DONE' });
    entityActions.addCategoryAction.mockResolvedValue({ status: 'DONE' });
    renderAll(
      <OrgCategories
        organizationId="SOL"
        categories={[
          { name: 'Patios', icon: '🌳', rule: 'BRACKETS', source: 'GLOBAL' },
          { name: 'Huerto', icon: '🥕', rule: 'EXEMPT', source: 'CUSTOM' }
        ]}
      />
    );
    const row = screen.getByText('Patios').closest('li')!;
    await userEvent.selectOptions(within(row).getByRole('combobox'), 'EXEMPT');
    // Cambia lo que se cobra en campañas nuevas: hasta confirmar no se llama al servidor, y «No» lo deja como estaba.
    expect(entityActions.setCategoryRuleAction).not.toHaveBeenCalled();
    expect(screen.getByTestId('category-rule-confirm')).toHaveTextContent('«Patios» pasará a 💚 0 % exenta en las campañas nuevas');
    await userEvent.click(screen.getByRole('button', { name: 'No, dejarla como está' }));
    expect(entityActions.setCategoryRuleAction).not.toHaveBeenCalled();
    expect(screen.queryByTestId('category-rule-confirm')).not.toBeInTheDocument();
    await userEvent.selectOptions(within(row).getByRole('combobox'), 'EXEMPT');
    await userEvent.click(screen.getByTestId('category-rule-confirm-yes'));
    await waitFor(() => expect(entityActions.setCategoryRuleAction).toHaveBeenCalledWith({ organizationId: 'SOL', category: { name: 'Patios', rule: 'EXEMPT' } }));
    expect(screen.getByText('propia')).toBeInTheDocument();
    expect(screen.getByTestId('category-add')).toBeDisabled();
    fireEvent.change(screen.getByTestId('category-name'), { target: { value: 'Biblioteca' } });
    await userEvent.click(screen.getByTestId('category-add'));
    await waitFor(() => expect(entityActions.addCategoryAction).toHaveBeenCalledWith({ organizationId: 'SOL', category: { name: 'Biblioteca', rule: 'EXEMPT' } }));
  });
});

describe('Sprint 5.2 · alertas de email: volver a poner en cola', () => {
  it('dice cuántos mensajes volvieron a la cola y cuántos no se pueden reactivar', async () => {
    consoleActions.requeueEmailsAction.mockResolvedValue({ status: 'REQUEUED', requeued: 3, skipped: 2 });
    renderAll(<RequeueEmailsButton alertId="a1" />);
    await userEvent.click(screen.getByTestId('requeue-emails'));
    await waitFor(() => expect(consoleActions.requeueEmailsAction).toHaveBeenCalledWith({ alertId: 'a1' }));
    expect(await screen.findByText(/2 emails no se pueden reactivar/)).toBeInTheDocument();
  });

  it('una alerta que ya no está abierta lo dice, y un fallo inesperado no se queda mudo', async () => {
    consoleActions.requeueEmailsAction.mockResolvedValueOnce({ status: 'NOT_OPEN' }).mockRejectedValueOnce(new Error('boom'));
    renderAll(<RequeueEmailsButton alertId="a1" />);
    await userEvent.click(screen.getByTestId('requeue-emails'));
    expect(await screen.findByText(/ya no estaba abierta/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('requeue-emails'));
    expect(await screen.findByText(/No se ha podido poner en cola/)).toBeInTheDocument();
  });
});

const popupView = (overrides: Partial<InitiativePopupView['row']> = {}, rest: Partial<InitiativePopupView> = {}): InitiativePopupView => {
  const row = buildBiInitiativeRow({
    id: 1,
    walletEscrowId: 'WLT-ESC-101',
    title: 'Patio cubierto',
    organizationId: 'SOL',
    organizationName: 'Colegio Sol',
    organizationSlug: 'colegio-sol',
    province: 'Madrid',
    status: 'FUNDRAISING',
    format: 'BUDGET',
    quarter: '2026-Q4',
    closesAt: '2099-12-15T10:00:00.000Z',
    goalCents: 100_000,
    raisedCents: 85_000,
    totalContributions: 12,
    bracketFeeCents: 4_000,
    maintFeeCents: 0,
    gatewayFeeCents: 1_500,
    absorbsGatewayCostByKorum: false,
    gatewayVatOnTop: false,
    realizedGuaranteeCents: 0,
    projectedGuaranteeAt100Cents: 0,
    approvedSponsorsFeeCents: 0,
    ticketMarginAt100Cents: 0,
    ticketMarginRealizedCents: 0,
    huchaTopupNetCents: 0,
    settled: { sourcesCents: { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 }, costsCents: 0 }
  });
  // Sin deudas por incumplimiento, el neto del 🚨 es el de la fila: la prueba que cambia uno sin el otro lo dice expresamente.
  const pricing = { pricingNetCents: overrides.netRevenueCents ?? row.pricingNetCents, pricingSunkCostsCents: overrides.sunkCostsCents ?? row.pricingSunkCostsCents };
  return {
    row: { ...row, isProfitableSelfBoost: true, ...pricing, ...overrides },
    publicPath: '/colegio-sol/iniciativas/1',
    sponsors: [{ id: 5, name: 'Panadería Luna', categoryLevel: 'ORO', status: 'APPROVED', amountCents: 25_000, feeCents: 3_750, isMatchingPool: false }],
    boost: { canArm: true, canDisarm: false, armedAt: null, capCents: 30_000, gapCents: 15_000, appliedCents: 0, appliedAt: null },
    fix: null,
    gatewayCover: null,
    ...rest
  };
};

/** El Auto-Impulso que se puede armar ahora y uno que no ofrece nada (Sprint 5.21). */
const ARMABLE: InitiativePopupView['boost'] = { canArm: true, canDisarm: false, armedAt: null, capCents: 30_000, gapCents: 15_000, appliedCents: 0, appliedAt: null };
const NO_BOOST: InitiativePopupView['boost'] = { ...ARMABLE, canArm: false };

describe('QA-A02 · pop-up ejecutivo de una iniciativa', () => {
  const open = async (view: InitiativePopupView, locale: Locale = 'es') => {
    consoleActions.loadInitiativePopupAction.mockResolvedValue({ status: 'OK', view });
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
    renderAll(<InitiativePopup initiativeId={1} onClose={vi.fn()} />, locale);
    await screen.findByTestId('popup-summary');
  };

  it('enseña enlace público, comercios participantes y el análisis con lo que falta', async () => {
    await open(popupView());
    expect(screen.getByTestId('popup-link')).toHaveTextContent('/colegio-sol/iniciativas/1');
    const sponsors = screen.getByTestId('popup-sponsors');
    expect(sponsors).toHaveTextContent('Panadería Luna');
    expect(sponsors).toHaveTextContent('Categoría ORO');
    expect(sponsors).toHaveTextContent('íntegros');
    expect(screen.getByTestId('popup-analysis')).toHaveTextContent('Falta para llegar al 100 %');
    expect(screen.getByTestId('popup-analysis')).toHaveTextContent('Neto de KORUM al completarse la meta');
    expect(screen.queryByTestId('popup-net-real-note')).not.toBeInTheDocument();
  });

  it.each(['EXPIRED', 'RESIZE_VOTING', 'REFUNDING', 'REFUNDED', 'CANCELLED'] as const)('una iniciativa que ya no se completará (%s) dice su neto real, sin lo que falta (N121)', async (status) => {
    await open(popupView({ status, isProfitableSelfBoost: false }, { boost: NO_BOOST }));
    const analysis = screen.getByTestId('popup-analysis');
    expect(analysis).toHaveTextContent('Neto real de KORUM (sin IVA)');
    expect(analysis).not.toHaveTextContent('Falta para llegar al 100 %');
    expect(analysis).not.toHaveTextContent('al completarse la meta');
    expect(screen.getByTestId('popup-net-real-note')).toHaveTextContent('ya no se completará');
  });

  it('«KORUM cubre la pasarela» que otra persona cambió antes: el aviso es una advertencia (ámbar, en alerta y sin la marca de hecho), no un éxito', async () => {
    consoleActions.setGatewayCoverAction.mockResolvedValue({ status: 'STALE' });
    await open(popupView({}, { gatewayCover: { available: true, lineInGoal: true, covered: false, lineCents: 1_210, costCents: 1_000, coveredAt: null, settles: true } }));
    await userEvent.type(screen.getByTestId('gateway-cover-note'), 'Campaña solidaria de arranque del barrio.');
    await userEvent.click(screen.getByTestId('gateway-cover-toggle'));
    const notice = await screen.findByTestId('popup-notice');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveAttribute('data-tone', 'warning');
    expect(notice).toHaveTextContent('Otra persona lo ha cambiado mientras tanto');
    expect(notice.textContent).not.toContain('✅');
    await waitFor(() => expect(notice).toHaveFocus());
  });

  it('«KORUM cubre la pasarela» en una campaña devuelta o cancelada: no dice que su pasarela se retiene al liquidar, porque no se liquida', async () => {
    await open(popupView({}, { gatewayCover: { available: false, lineInGoal: true, covered: false, lineCents: 1_210, costCents: 1_000, coveredAt: null, settles: false } }));
    const status = screen.getByTestId('gateway-cover-status');
    expect(status).toHaveTextContent('Esta campaña no se va a liquidar');
    expect(status.textContent).not.toContain('se retienen al liquidar');
    // Tampoco añade el párrafo de «no se puede cambiar»: el estado ya lo explica todo.
    expect(screen.queryByTestId('gateway-cover-locked')).not.toBeInTheDocument();
  });

  it('armar el Auto-Impulso (Sprint 5.21, decisión 239): enseña el tope y lo que falta, se confirma antes y no mueve dinero', async () => {
    consoleActions.setSelfBoostAction.mockResolvedValue({ status: 'ARMED', capCents: 30_000, gapCents: 15_000 });
    await open(popupView());
    const panel = screen.getByTestId('boost-panel');
    expect(within(panel).getByTestId('boost-cap')).toHaveTextContent('300,00 €');
    expect(within(panel).getByTestId('boost-gap')).toHaveTextContent('150,00 €');
    expect(panel).toHaveTextContent('nunca una aportación a la hucha');
    expect(screen.queryByTestId('boost-over-cap')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('boost-start'));
    // Hasta confirmar no se arma nada.
    expect(consoleActions.setSelfBoostAction).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: /Confirma que lo armas/ })).toHaveTextContent('Nadie lo verá antes');
    await userEvent.click(screen.getByTestId('boost-confirm'));
    await waitFor(() => expect(consoleActions.setSelfBoostAction).toHaveBeenCalledWith({ initiativeId: 1, armed: true }));
    // El aviso de éxito vive dentro del diálogo (un aviso global quedaría tapado por el fondo modal) y recibe el foco.
    const notice = await screen.findByTestId('popup-notice');
    expect(notice).toHaveTextContent('Auto-Impulso armado, con un tope de 300,00 €');
    await waitFor(() => expect(notice).toHaveFocus());
  });

  it('«Cancelar» en la confirmación no arma nada y deja el botón', async () => {
    await open(popupView());
    await userEvent.click(screen.getByTestId('boost-start'));
    await userEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(consoleActions.setSelfBoostAction).not.toHaveBeenCalled();
    expect(screen.getByTestId('boost-start')).toBeInTheDocument();
  });

  it('armado: dice desde cuándo y se desarma en un clic', async () => {
    consoleActions.setSelfBoostAction.mockResolvedValue({ status: 'DISARMED', capCents: 30_000, gapCents: 15_000 });
    await open(popupView({}, { boost: { ...ARMABLE, canArm: false, canDisarm: true, armedAt: '2026-12-01T10:00:00.000Z' } }));
    expect(screen.getByTestId('boost-armed')).toHaveTextContent('Armado desde el 1 dic 2026');
    expect(screen.queryByTestId('boost-start')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('boost-disarm'));
    await waitFor(() => expect(consoleActions.setSelfBoostAction).toHaveBeenCalledWith({ initiativeId: 1, armed: false }));
    expect(await screen.findByTestId('popup-notice')).toHaveTextContent('Auto-Impulso desarmado');
  });

  it('si lo que falta pasa del tope lo avisa: al cerrar así, vencería como cualquier otra', async () => {
    await open(popupView({}, { boost: { ...ARMABLE, gapCents: 40_000 } }));
    expect(screen.getByTestId('boost-over-cap')).toHaveTextContent('pasa del tope');
  });

  it('aplicado al cerrar: dice la bonificación y no ofrece armar ni desarmar', async () => {
    await open(popupView({ status: 'GOAL_REACHED', missingTo100Cents: 0 }, { boost: { ...NO_BOOST, appliedCents: 15_000, appliedAt: '2026-12-15T23:00:00.000Z', armedAt: '2026-12-01T10:00:00.000Z' } }));
    expect(screen.getByTestId('boost-applied')).toHaveTextContent('Bonificación aplicada al cerrar: 150,00 € sobre la comisión de KORUM');
    expect(screen.queryByTestId('boost-start')).not.toBeInTheDocument();
    expect(screen.queryByTestId('boost-disarm')).not.toBeInTheDocument();
  });

  it.each([
    ['NO_ROOM', /no deja margen/, true],
    ['NOT_ALLOWED', /ya no admite este cambio/, true],
    ['REAUTH_REQUIRED', /código de verificación/, false],
    ['INVALID', /No se ha podido leer la petición/, false]
  ])('si el servidor responde %s lo dice con texto y no da por hecho nada', async (status, message, reloads) => {
    consoleActions.setSelfBoostAction.mockResolvedValue({ status });
    await open(popupView());
    const loads = consoleActions.loadInitiativePopupAction.mock.calls.length;
    await userEvent.click(screen.getByTestId('boost-start'));
    await userEvent.click(screen.getByTestId('boost-confirm'));
    expect(await screen.findByTestId('popup-problem')).toHaveTextContent(message);
    // Si la campaña cambió, la ficha se recarga para enseñar lo de ahora.
    if (reloads) await waitFor(() => expect(consoleActions.loadInitiativePopupAction.mock.calls.length).toBeGreaterThan(loads));
    else expect(screen.getByTestId('boost-start')).toBeInTheDocument();
  });

  it('una campaña que ya no recauda no ofrece el Auto-Impulso', async () => {
    await open(popupView({ status: 'GOAL_REACHED', raisedCents: 100_000, missingTo100Cents: 0 }, { boost: NO_BOOST }));
    expect(screen.queryByTestId('boost-panel')).not.toBeInTheDocument();
  });

  it('con retorno negativo avisa con 🚨 y ofrece corregir solo si hay algo que no rompa lo prometido; una campaña publicada lo explica', async () => {
    consoleActions.fixTariffAction.mockResolvedValue({ status: 'FIXED', organizationChanged: true });
    await open(popupView({ isNegativeReturnAlert: true, tariffFixApplies: true, isProfitableSelfBoost: false, netRevenueCents: -6_250, gatewayLossCents: 6_250 }, { fix: { available: true, publishedLeftUntouched: true }, boost: NO_BOOST }));
    expect(screen.getByTestId('popup-negative')).toHaveTextContent('retorno negativo');
    // Con retorno negativo el servidor no deja armar el Auto-Impulso: primero se corrigen las tarifas.
    expect(screen.queryByTestId('boost-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('fix-panel')).toHaveTextContent('ya está publicada');
    await userEvent.click(screen.getByTestId('fix-tariff'));
    await waitFor(() => expect(consoleActions.fixTariffAction).toHaveBeenCalledWith({ initiativeId: 1 }));
  });

  it('si el negativo viene de un Auto-Impulso ya gastado, lo dice así (no como coste de pasarela) y no ofrece subir tarifas; si sin ese gasto seguiría negativo, sí (auditoría financiera del 5.2)', async () => {
    await open(popupView({ isNegativeReturnAlert: true, tariffFixApplies: false, isProfitableSelfBoost: false, netRevenueCents: -14_000, gatewayLossCents: 0, sunkCostsCents: 15_000 }, { fix: { available: true, publishedLeftUntouched: false } }));
    expect(screen.getByTestId('popup-negative-text')).toHaveTextContent('ya ha asumido 150,00 € en esta campaña entre Auto-Impulso, contracargos, el coste de devolver y deudas de la entidad que no se cobran');
    expect(screen.getByTestId('popup-negative-text')).not.toHaveTextContent('coste de pasarela');
    expect(screen.queryByTestId('fix-panel')).not.toBeInTheDocument();
  });

  it('con coste de pasarela y gasto ya asentado a la vez, dice las dos cosas y ofrece corregir las tarifas', async () => {
    await open(popupView({ isNegativeReturnAlert: true, tariffFixApplies: true, isProfitableSelfBoost: false, netRevenueCents: -20_000, gatewayLossCents: 6_250, sunkCostsCents: 5_000 }, { fix: { available: true, publishedLeftUntouched: false } }));
    expect(screen.getByTestId('popup-negative-text')).toHaveTextContent('asume 62,50 € de coste de pasarela de pago y ya ha gastado 50,00 €');
    expect(screen.getByTestId('fix-panel')).toBeInTheDocument();
  });

  it('con una deuda por incumplimiento, el 🚨 enseña el neto que lo decide y dice en qué queda la fila con ella (auditoría financiera del 5.20c3)', async () => {
    await open(popupView({ status: 'REFUNDED', isNegativeReturnAlert: true, tariffFixApplies: false, isProfitableSelfBoost: false, netRevenueCents: 3_500, pricingNetCents: -1_500, gatewayLossCents: 1_500, sunkCostsCents: 0, penaltiesCents: 5_000 }));
    expect(screen.getByTestId('popup-negative')).toHaveTextContent('¡Peligro de retorno negativo para KORUM! (-15,00 €)');
    expect(screen.getByTestId('popup-negative')).not.toHaveTextContent('(35,00 €)');
    expect(screen.getByTestId('popup-negative-breach')).toHaveTextContent('Sin contar 50,00 € de deudas por incumplimiento, que no son un precio: con ellas, KORUM queda en 35,00 €.');
    // Con ellas la fila sí deja ingresos: la frase del 🚨 dice que no las cuenta (revisión extra del 5.20c3).
    expect(screen.getByTestId('popup-negative-text')).toHaveTextContent(/^Sin contar las deudas por incumplimiento, esta iniciativa no deja ingresos a KORUM/);
    // Sin deudas por incumplimiento, esa frase no sale y la del 🚨 empieza como siempre.
    cleanup();
    await open(popupView({ isNegativeReturnAlert: true, tariffFixApplies: true, isProfitableSelfBoost: false, netRevenueCents: -6_250, gatewayLossCents: 6_250 }, { fix: { available: false, publishedLeftUntouched: true } }));
    expect(screen.queryByTestId('popup-negative-breach')).not.toBeInTheDocument();
    expect(screen.getByTestId('popup-negative-text')).toHaveTextContent(/^Esta iniciativa no deja ingresos a KORUM/);
  });

  it('si KORUM dejó de reclamar una comisión, la frase dice por separado lo que sumó y lo que pierde, nunca «Sin contar -21,00 €» (auditoría financiera y revisión extra del 5.20c3)', async () => {
    // Campaña al 0 % cerrada: 100,00 € de base de la comisión y 121,00 € dejados de reclamar (su IVA dentro), más un céntimo de pérdida de verdad.
    const emptySources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };
    await open(popupView({ status: 'CLOSED', isNegativeReturnAlert: true, tariffFixApplies: false, isProfitableSelfBoost: false, sourcesCents: { ...emptySources, bracketFeeCents: 10_000 }, netRevenueCents: -2_101, pricingNetCents: -1, gatewayLossCents: 0, sunkCostsCents: 12_101, pricingSunkCostsCents: 1 }));
    expect(screen.getByTestId('popup-negative')).toHaveTextContent('(-0,01 €)');
    expect(screen.getByTestId('popup-negative-text')).toHaveTextContent('ya ha asumido 0,01 €');
    expect(screen.getByTestId('popup-negative-breach')).toHaveTextContent(
      'Sin contar 100,00 € de deudas por incumplimiento ni 121,00 € que KORUM pierde por las que dejó de reclamar, que no son un precio: con todo ello, KORUM queda en -21,01 €.'
    );
    expect(screen.getByTestId('popup-negative-breach')).not.toHaveTextContent('-21,00');
  });

  it('sin 🚨, el análisis dice cuánto suman las deudas por incumplimiento al neto y en qué queda sin ellas (revisión extra del 5.20c3)', async () => {
    // Iniciativa cerrada con una penalización de 50,00 €: el neto de la fila es 60,00 € y, sin ella, 10,00 €, que es lo que mira el 🚨.
    await open(popupView({ status: 'CLOSED', isNegativeReturnAlert: false, isProfitableSelfBoost: false, netRevenueCents: 6_000, pricingNetCents: 1_000, sunkCostsCents: 0, penaltiesCents: 5_000 }));
    expect(screen.getByTestId('popup-analysis')).toBeInTheDocument();
    expect(screen.getByTestId('popup-analysis-breach')).toHaveTextContent('Este neto incluye 50,00 € de deudas por incumplimiento, que no son un precio y el 🚨 no las tiene en cuenta: sin ellas, KORUM queda en 10,00 €.');
    // Si KORUM la dejó de reclamar entera, se dice lo que sumó y lo que pierde, y el neto sin ellas es el mismo.
    cleanup();
    await open(popupView({ status: 'CLOSED', isNegativeReturnAlert: false, isProfitableSelfBoost: false, netRevenueCents: 1_000, pricingNetCents: 1_000, sunkCostsCents: 5_000, pricingSunkCostsCents: 0, penaltiesCents: 5_000 }));
    expect(screen.getByTestId('popup-analysis-breach')).toHaveTextContent(
      'Este neto incluye 50,00 € de deudas por incumplimiento y descuenta 50,00 € que KORUM pierde por las que dejó de reclamar, que no son un precio y el 🚨 no los tiene en cuenta: sin todo ello, KORUM queda en 10,00 €.'
    );
    // Sin deudas por incumplimiento, el análisis no dice nada de ellas.
    cleanup();
    await open(popupView({ status: 'CLOSED', isNegativeReturnAlert: false, isProfitableSelfBoost: false, netRevenueCents: 1_000, sunkCostsCents: 0 }));
    expect(screen.queryByTestId('popup-analysis-breach')).not.toBeInTheDocument();
  });

  it('sin nada que corregir no hay botón, solo la explicación', async () => {
    await open(popupView({ isNegativeReturnAlert: true, tariffFixApplies: true, isProfitableSelfBoost: false, netRevenueCents: -6_250, gatewayLossCents: 6_250 }, { fix: { available: false, publishedLeftUntouched: true } }));
    expect(screen.queryByTestId('fix-tariff')).not.toBeInTheDocument();
    expect(screen.getByTestId('fix-panel')).toHaveTextContent('su pizarra no se toca');
  });

  it.each(LOCALES)('el título, el análisis y el botón del Auto-Impulso salen en %s', async (locale) => {
    await open(popupView(), locale);
    expect(screen.getByRole('heading', { name: 'Patio cubierto' })).toBeInTheDocument();
    expect(screen.getByTestId('boost-start')).toBeInTheDocument();
    expect(screen.getByTestId('boost-gap').textContent).toMatch(/150/);
  });
});

describe('Sprint 5.20c2b · suspender: el alcance y el motivo que se envían son los que se ven', () => {
  it('la deuda vencida solo suspende a toda la entidad: al elegir una campaña hay que elegir otro motivo, con aviso y sin poder enviar hasta hacerlo', async () => {
    entityActions.suspendEntityAction.mockResolvedValue({ status: 'DONE' });
    renderAll(<SuspendForm organizationId="org-1" initiatives={[{ id: 7, title: 'Huerto escolar' }]} entitySuspended={false} />);
    const reason = screen.getByTestId('standing-reason');
    await userEvent.selectOptions(reason, 'OVERDUE_DEBT');
    await userEvent.selectOptions(screen.getByTestId('standing-scope'), '7');
    expect(reason).toHaveValue('');
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    expect(within(reason).queryByRole('option', { name: 'Deuda vencida con KORUM sin pagar' })).toBeNull();
    expect(screen.getByTestId('standing-visibility')).toHaveTextContent('la deuda vencida solo puede suspender a toda la entidad');
    fireEvent.change(screen.getByTestId('standing-facts'), { target: { value: 'Hechos comprobados de esta campaña.' } });
    await userEvent.click(screen.getByTestId('standing-suspend-confirm'));
    expect(screen.getByTestId('standing-suspend-submit')).toBeDisabled();
    await userEvent.selectOptions(reason, 'FRAUD');
    expect(screen.getByTestId('standing-suspend-submit')).toBeEnabled();
    await userEvent.click(screen.getByTestId('standing-suspend-submit'));
    expect(entityActions.suspendEntityAction).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1', initiativeId: '7', reason: 'FRAUD' }));
  });

  it('si la campaña elegida deja de estar en la lista (se acaba de suspender), se ve y se envía la primera opción, y vuelve la deuda vencida', async () => {
    entityActions.suspendEntityAction.mockResolvedValue({ status: 'DONE' });
    const view = renderAll(<SuspendForm organizationId="org-1" initiatives={[{ id: 7, title: 'Huerto escolar' }, { id: 8, title: 'Toldos' }]} entitySuspended={false} />);
    await userEvent.selectOptions(screen.getByTestId('standing-scope'), '7');
    view.rerender(
      <NextIntlClientProvider locale="es" messages={es}>
        {withToasts(<SuspendForm organizationId="org-1" initiatives={[{ id: 8, title: 'Toldos' }]} entitySuspended={false} />)}
      </NextIntlClientProvider>
    );
    expect(screen.getByTestId('standing-scope')).toHaveValue('');
    expect(within(screen.getByTestId('standing-reason')).getByRole('option', { name: 'Deuda vencida con KORUM sin pagar' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('standing-reason'), 'OVERDUE_DEBT');
    fireEvent.change(screen.getByTestId('standing-facts'), { target: { value: 'Deuda vencida sin pagar desde hace un mes.' } });
    await userEvent.click(screen.getByTestId('standing-suspend-confirm'));
    await userEvent.click(screen.getByTestId('standing-suspend-submit'));
    expect(entityActions.suspendEntityAction).toHaveBeenCalledWith(expect.objectContaining({ initiativeId: '', reason: 'OVERDUE_DEBT' }));
  });
});
