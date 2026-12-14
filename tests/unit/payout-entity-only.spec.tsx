import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalsNoticeProvider } from '@/components/panel/approvals-notice';
import { CampaignPayoutForm } from '@/components/panel/campaign-payout-form';
import { CampaignPayoutPending } from '@/components/panel/campaign-payout-pending';
import { SignatureModeForm } from '@/components/panel/signature-mode-form';
import type { DeclaredPurpose } from '@/core/studio/exempt-review-rules';
import type { PendingPayoutView, ReadyInitiativeView } from '@/services/panel/campaign-payouts-data';
import { purposeCommittedIn } from '@/core/studio/tariff-terms';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * Sprint 5.19 · QA-PAY14 y QA-SEC14 en pantalla (decisiones 36, 37, 149 y 151):
 *
 * - pedir una liquidación ya no ofrece otro destino que la cuenta verificada de la entidad, el justificante es opcional y hace falta la casilla del destino del
 *   dinero (en una campaña al 0 %, con lo declarado a la vista);
 * - una liquidación antigua hacia un proveedor no se puede firmar: se dice y se ofrece pedirla de nuevo;
 * - pasar a firma única lleva los textos validados (`docs/legal/primeras-capas.md` §9) y dice adónde se avisa cada liberación; sin email general, lo recuerda.
 */

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const actions = { requestPayoutAction: vi.fn(), requestPayoutSignatureAction: vi.fn(), retryPayoutAction: vi.fn(), changeSignatureModeAction: vi.fn() };
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/actions', () => ({
  requestPayoutAction: (...args: unknown[]) => actions.requestPayoutAction(...args),
  requestPayoutSignatureAction: (...args: unknown[]) => actions.requestPayoutSignatureAction(...args),
  retryPayoutAction: (...args: unknown[]) => actions.retryPayoutAction(...args)
}));
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/team-actions', () => ({ changeSignatureModeAction: (...args: unknown[]) => actions.changeSignatureModeAction(...args) }));
vi.mock('@/components/account/reauth-dialog', () => ({ ReauthDialog: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
});

const initiative = (overrides: Partial<ReadyInitiativeView> = {}): ReadyInitiativeView => ({
  id: 7,
  title: 'Toldos para el patio',
  walletEscrowId: 'WLT-ESC-101',
  format: 'BUDGET',
  raisedCents: 300_000,
  goalCents: 300_000,
  netPaidCents: 270_000,
  korumFeeCents: 20_000,
  selfBoostCents: 0,
  gatewayInGoalCents: 10_000,
  surplus: { surplusCents: 0, surplusFeeCents: 0, surplusGatewayCents: 0, surplusNetCents: 0 },
  entityCharge: null,
  debtCollection: null,
  declared: null,
  blockers: [],
  window: null,
  autoDeliveryAt: null,
  autoDeliveryDue: false,
  pending: null,
  ...overrides
});

const pending = (overrides: Partial<PendingPayoutView> = {}): PendingPayoutView => ({
  id: 12,
  reference: 'LQ-12',
  destinationType: 'ORGANIZATION',
  beneficiaryName: 'AMPA Sol',
  ibanBank: null,
  ibanLast4: null,
  requestedBy: 'Marta Soler',
  netPaidCents: 270_000,
  purposeConfirmed: true,
  requestAgain: null,
  invoice: null,
  invoiceValid: false,
  stale: false,
  updatedAt: '2026-11-30T10:00:00.000Z',
  signed: 0,
  slots: [
    { role: 'DIRECTOR', holderLabel: 'Dirección del centro', signedBy: null },
    { role: 'COSIGNER', holderLabel: 'Presidencia del AMPA', signedBy: null }
  ],
  mySlotOpen: true,
  myChallengeExpiresAt: null,
  ...overrides
});

const form = (view: ReadyInitiativeView, organizationAccount = true) =>
  renderWithIntl(
    <ApprovalsNoticeProvider>
      <CampaignPayoutForm orgSlug="sol" initiative={view} beneficiaryName="AMPA Sol" organizationAccount={organizationAccount} maxInvoiceBytes={4 * 1024 * 1024} />
    </ApprovalsNoticeProvider>
  );

describe('QA-PAY14 · pedir la liquidación', () => {
  it('solo ofrece la cuenta verificada de la entidad: ni otro destino ni datos de un proveedor', () => {
    form(initiative());
    expect(screen.getByTestId('payout-destination-7')).toHaveTextContent('A la cuenta verificada de AMPA Sol');
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByText(/IBAN/)).not.toBeInTheDocument();
    expect(screen.queryByText(/proveedor que habéis elegido/)).not.toBeInTheDocument();
    // El justificante es opcional y se dice con claridad.
    expect(screen.getByLabelText('Justificante (opcional)')).toBeInTheDocument();
    expect(screen.getByText(/Si aún no lo tenéis, podéis liquidar igualmente/)).toBeInTheDocument();
  });

  it('sin la casilla del destino del dinero no se envía nada y el error va junto a la casilla; con ella, se pide sin justificante', async () => {
    const user = userEvent.setup();
    actions.requestPayoutAction.mockResolvedValue({ status: 'OK', expiresAt: '2026-12-03T10:00:00.000Z', updated: false });
    form(initiative());
    await user.click(screen.getByRole('button', { name: /Pedir la liquidación y firmar/ }));
    expect(actions.requestPayoutAction).not.toHaveBeenCalled();
    const check = screen.getByTestId('payout-purpose-check');
    expect(check).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Marcad la casilla del destino del dinero');
    expect(check).toHaveFocus();

    await user.click(check);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Pedir la liquidación y firmar/ }));
    await waitFor(() => expect(actions.requestPayoutAction).toHaveBeenCalledWith('sol', { initiativeId: 7, invoiceFileId: null, purposeConfirmed: true }));
  });

  it('la casilla habla de lo que es: una campaña, un evento o una venta, o el destino declarado de una campaña al 0 %', () => {
    const { unmount } = form(initiative());
    expect(screen.getByText('Confirmamos que este dinero se destina a lo que describe la campaña y no a otra cosa.')).toBeInTheDocument();
    unmount();
    const ticketing = form(initiative({ format: 'TICKETING' }));
    expect(screen.getByText(/se destina a la entidad y a lo que describe este evento o esta venta/)).toBeInTheDocument();
    ticketing.unmount();
    form(initiative({ declared: { purposeType: 'NGO_DONATION', payeeName: 'Banco de Alimentos' } }));
    expect(screen.getByTestId('payout-declared-7')).toHaveTextContent('Destino declarado: Donación a una ONG o a una causa solidaria · Se pagará a: Banco de Alimentos');
    expect(screen.getByText('Confirmamos que este dinero se destina al destino declarado de esta campaña y no a otra cosa.')).toBeInTheDocument();
  });

  it('sin la cuenta de la entidad en PAYCOMET no se puede pedir, se explica y no se da la cuenta por verificada', () => {
    form(initiative(), false);
    expect(screen.getByRole('button', { name: /Pedir la liquidación y firmar/ })).toBeDisabled();
    expect(screen.getByText(/Aún no tenéis la cuenta de la entidad en PAYCOMET/)).toBeInTheDocument();
    expect(screen.getByTestId('payout-destination-7')).toHaveTextContent('A la cuenta de AMPA Sol, cuando esté lista en PAYCOMET');
    expect(screen.getByTestId('payout-destination-7')).not.toHaveTextContent('verificada');
  });

  it('quitar el justificante vacía el selector y le devuelve el foco; tras pedirla, la casilla vuelve a estar sin marcar', async () => {
    const user = userEvent.setup();
    actions.requestPayoutAction.mockResolvedValue({ status: 'OK', expiresAt: '2026-12-03T10:00:00.000Z', updated: true });
    form(initiative({ pending: { id: 12, reference: 'LQ-12', destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA Sol', ibanBank: null, ibanLast4: null, requestedBy: 'Marta Soler', netPaidCents: 270_000, purposeConfirmed: true, requestAgain: null, invoice: { fileId: 'cm3abcdefghijklmnopqrstuv', mimeType: 'application/pdf', sizeBytes: 2_000 }, invoiceValid: true, stale: false, updatedAt: '2026-11-30T10:00:00.000Z', signed: 0, slots: [], mySlotOpen: true, myChallengeExpiresAt: null } }));
    expect(screen.getByTestId('payout-invoice-ready')).toHaveTextContent('Justificante adjunto: el que ya subisteis');
    await user.click(screen.getByTestId('payout-invoice-remove'));
    expect(screen.queryByTestId('payout-invoice-ready')).not.toBeInTheDocument();
    const input = screen.getByLabelText('Justificante (opcional)') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input).toHaveFocus();
    await user.click(screen.getByTestId('payout-purpose-check'));
    await user.click(screen.getByRole('button', { name: /Guardar los cambios y volver a firmar/ }));
    await waitFor(() => expect(actions.requestPayoutAction).toHaveBeenCalledWith('sol', { initiativeId: 7, invoiceFileId: null, purposeConfirmed: true }));
    await waitFor(() => expect(screen.getByTestId('payout-purpose-check')).not.toBeChecked());
  });
});

describe('QA-PAY14 · liquidación que espera firmas', () => {
  const card = (payout: PendingPayoutView, declared: DeclaredPurpose | null = null, format: 'BUDGET' | 'TICKETING' = 'BUDGET') =>
    renderWithIntl(
      <ApprovalsNoticeProvider>
        <CampaignPayoutPending orgSlug="sol" initiativeId={7} payout={payout} format={format} declared={declared} canAct blocked={false} editor={<p data-testid="editor">formulario</p>} />
      </ApprovalsNoticeProvider>
    );

  it('dice que quien la pidió confirmó el destino del dinero, que va a la cuenta de la entidad y que no lleva justificante (es opcional)', () => {
    card(pending());
    expect(screen.getByText('Para la cuenta de AMPA Sol')).toBeInTheDocument();
    expect(screen.getByTestId('payout-purpose-confirmed')).toHaveTextContent('Quien la pidió confirmó que el dinero se destina a lo que describe la campaña.');
    expect(screen.getByText('Sin justificante adjunto (es opcional).')).toBeInTheDocument();
    // Sin justificante se puede firmar: se ofrece pedir el enlace.
    expect(screen.getByRole('button', { name: /Pedir mi enlace de firma/ })).toBeInTheDocument();
    expect(screen.queryByTestId('payout-invoice-invalid')).not.toBeInTheDocument();
  });

  it('en una campaña al 0 %, quien firma ve el destino declarado y a quién se pagará', () => {
    card(pending(), { purposeType: 'SCHOLARSHIP', payeeName: 'Comedor escolar' });
    expect(screen.getByTestId('payout-purpose-confirmed')).toHaveTextContent('destino declarado: Becas: comedor, material o actividades para quien lo necesita · se pagará a Comedor escolar');
  });

  it('en un evento o una venta de vales la confirmación habla del evento o la venta, no de «la campaña»', () => {
    card(pending(), null, 'TICKETING');
    expect(screen.getByTestId('payout-purpose-confirmed')).toHaveTextContent('se destina a la entidad y a lo que describe el evento o la venta');
  });

  it('una liquidación pedida antes de que existiera la casilla del destino no se puede firmar: se explica y se abre el cambio para pedirla de nuevo', () => {
    card(pending({ purposeConfirmed: false, requestAgain: 'PURPOSE_NOT_CONFIRMED' }));
    expect(screen.getByTestId('payout-purpose-missing')).toHaveTextContent('Pedidla de nuevo aquí abajo');
    expect(screen.queryByRole('button', { name: /Pedir mi enlace de firma/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('editor')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'No cambiar nada' })).not.toBeInTheDocument();
  });

  it('una liquidación antigua hacia un proveedor no se puede firmar: se explica y se abre el cambio para pedirla de nuevo', () => {
    card(pending({ destinationType: 'PROVIDER', beneficiaryName: 'Toldos Mediterráneo, S.L.', ibanBank: '2100', ibanLast4: '1332', purposeConfirmed: false, requestAgain: 'PROVIDER_UNAVAILABLE' }));
    expect(screen.getByTestId('payout-provider-retired')).toHaveTextContent('el dinero se entrega solo a la cuenta de la entidad');
    expect(screen.queryByRole('button', { name: /Pedir mi enlace de firma/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('editor')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'No cambiar nada' })).not.toBeInTheDocument();
  });

  it('un justificante adjunto que dejó de valer impide firmar hasta cambiarlo o quitarlo', () => {
    card(pending({ invoice: { fileId: 'cm3abcdefghijklmnopqrstuv', mimeType: 'application/pdf', sizeBytes: 2_000 }, invoiceValid: false }));
    expect(screen.getByTestId('payout-invoice-invalid')).toHaveTextContent('El justificante ya no es válido');
    expect(screen.queryByRole('button', { name: /Pedir mi enlace de firma/ })).not.toBeInTheDocument();
  });
});

describe('QA-SEC14 · firma única: confirmación y aviso al email general', () => {
  const mode = (props: { mode: 'DOUBLE' | 'SINGLE'; generalEmailSet: boolean }) =>
    renderWithIntl(
      <ApprovalsNoticeProvider>
        <SignatureModeForm orgSlug="sol" canChange email="d@sol.example" {...props} />
      </ApprovalsNoticeProvider>
    );

  it('al pasar a firma única la casilla lleva la frase de los estatutos y el órgano de gobierno, y debajo dice adónde se avisa cada liberación', async () => {
    mode({ mode: 'DOUBLE', generalEmailSet: true });
    await userEvent.click(screen.getByTestId('signature-mode-open'));
    expect(screen.getByText('Con la firma única, una sola persona aprueba y libera el dinero, sin que nadie más lo revise, y el cambio es inmediato.')).toBeInTheDocument();
    expect(
      screen.getByText('Confirmo que la entidad asume esa responsabilidad y que este modo es conforme con los estatutos de la entidad y con lo que haya acordado su órgano de gobierno.')
    ).toBeInTheDocument();
    expect(screen.getByTestId('signature-mode-email-notice')).toHaveTextContent('Con la firma única, cada liberación de dinero se avisará al email general de la entidad.');
    // La casilla se describe con el texto de arriba y con el aviso de debajo.
    const described = screen.getByTestId('signature-mode-confirm').getAttribute('aria-describedby') ?? '';
    expect(described.split(' ')).toContain(screen.getByTestId('signature-mode-email-notice').id);
  });

  it('si la entidad aún no tiene email general (es opcional), lo dice antes de cambiar y lo recuerda después', async () => {
    const { unmount } = mode({ mode: 'DOUBLE', generalEmailSet: false });
    await userEvent.click(screen.getByTestId('signature-mode-open'));
    expect(screen.getByTestId('signature-mode-email-notice')).toHaveTextContent('Aún no lo habéis indicado');
    // Sigue pudiendo cambiar: no es obligatorio (decisión 151).
    await userEvent.click(screen.getByTestId('signature-mode-confirm'));
    expect(screen.getByTestId('signature-mode-submit')).toBeEnabled();
    unmount();

    const single = mode({ mode: 'SINGLE', generalEmailSet: false });
    expect(screen.getByTestId('signature-mode-general-email')).toHaveTextContent('el aviso de cada liberación de dinero no le llega a nadie más');
    single.unmount();
    mode({ mode: 'SINGLE', generalEmailSet: true });
    expect(screen.getByTestId('signature-mode-general-email')).toHaveTextContent('Cada liberación de dinero se avisa al email general de la entidad');
  });

  it('con doble firma no se habla del email general', () => {
    mode({ mode: 'DOUBLE', generalEmailSet: false });
    expect(screen.queryByTestId('signature-mode-general-email')).not.toBeInTheDocument();
  });
});

describe('decisión 150 · el compromiso de una aceptación guardada', () => {
  it('lo dicen las guardadas desde el Sprint 5.19; las de una campaña al 0 % enviada a revisión antes ya lo llevaban (era su compromiso con lo declarado)', () => {
    expect(purposeCommittedIn({ purpose: 'PUBLISH', purposeCommitment: true })).toBe(true);
    expect(purposeCommittedIn({ purpose: 'PUBLISH', purposeCommitment: false })).toBe(false);
    expect(purposeCommittedIn({ purpose: 'REVIEW', purposeCommitment: false })).toBe(true);
  });
});

describe('Sprint 5.24b · liquidación anulada porque la recaudación se reabrió (N114)', () => {
  it('lo explica y no dice que falte la firma de la otra persona: no hay nada que pueda firmar', () => {
    renderWithIntl(
      <ApprovalsNoticeProvider>
        <CampaignPayoutPending orgSlug="sol" initiativeId={7} payout={pending({ requestAgain: 'CAMPAIGN_REOPENED' })} format="BUDGET" declared={null} canAct blocked={false} editor={<p data-testid="editor">formulario</p>} />
      </ApprovalsNoticeProvider>
    );
    expect(screen.getByTestId('payout-reopened')).toHaveTextContent('La recaudación se reabrió');
    expect(screen.queryByText(/Falta la firma de la otra persona/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Pedir mi enlace de firma/ })).toBeNull();
    expect(screen.getByTestId('editor')).toBeInTheDocument();
  });
});
