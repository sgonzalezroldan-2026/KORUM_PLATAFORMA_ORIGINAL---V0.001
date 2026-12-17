import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PosterConfigurator } from '@/components/panel/poster-configurator';
import { StudioPicker } from '@/components/panel/studio-picker';
import { StudioWorkbench, type StudioWorkbenchProps } from '@/components/panel/studio-workbench';
import { TemplateArt } from '@/components/panel/template-illustration';
import { CAMPAIGN_TEMPLATES } from '@/core/studio/campaign-templates';
import type { StudioContext } from '@/core/studio/studio-board';
import { blankStudioDraft, TICKETING_CATEGORY, type StudioDraft } from '@/core/studio/studio-draft';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('../../messages/es.json')).default;
  return { getTranslations: async ({ namespace }: { namespace: 'panel.studio' }) => createTranslator({ locale: 'es', messages, namespace }) };
});

const mocks = vi.hoisted(() => ({
  publish: vi.fn(),
  save: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn()
}));

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  usePathname: () => '/panel/cervantes/estudio',
  useRouter: () => ({ refresh: mocks.refresh, replace: mocks.replace })
}));
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/estudio/actions', () => ({
  publishStudioAction: mocks.publish,
  saveStudioAction: mocks.save
}));

/** `Intl` separa el importe del símbolo con un espacio duro; las pruebas comparan con espacios normales. */
const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ');

const CONTEXT: StudioContext = {
  vertical: 'SCHOOL',
  bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } },
  gateway: { pctBps: 100, fixedCents: 9 },
  donationTicketCents: 2500,
  exemptRemainingCents: 100_000,
  medalGrantAvailableCents: 0,
  medalRank: 0,
  maint: { active: false, perInitCents: 4900, annualCapCents: 14_700, paidCents: 0 },
  ticketFee: { fixedCents: 45, pctBps: 200 },
  voucherFee: { fixedCents: 45, pctBps: 200 },
  forProfitSchool: false,
  maxCampaignDays: 60,
  categories: [
    { name: 'Infraestructura y Confort', icon: '🌡️', rule: 'BRACKETS' },
    { name: 'Comunidad y Viajes', icon: '🎒', rule: 'EXEMPT' },
    { name: TICKETING_CATEGORY, icon: '🎟️', rule: 'EXEMPT' }
  ],
  kybVerified: true
};

const REWARDS = { cinema: 'Cine', games: 'Juegos', noHomework: 'Sin deberes' } as const;

function props(draft: StudioDraft, overrides: Partial<StudioWorkbenchProps> = {}): StudioWorkbenchProps {
  return { orgSlug: 'cervantes', context: CONTEXT, initialDraft: draft, lock: 'NONE', stored: null, rewardPresets: REWARDS, nowIso: '2026-11-10T10:00:00Z', today: '2026-11-10', maxCloseOn: '2027-01-08', justPublished: false, ...overrides };
}

const budget = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({ ...blankStudioDraft('BUDGET', 'SCHOOL', '2026-12-10'), initiativeId: 7, title: 'Aulas frescas', description: 'Ventilación', category: 'Infraestructura y Confort', costMatCents: 380_000, costInstCents: 130_000, rewardText: REWARDS.cinema, ...overrides });

describe('QA-S01 · Estudio de edición', () => {
  it('la pizarra enseña la meta cuadrada y el mantenimiento a 0 solo como «0,00 €», sin «desactivado»', () => {
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    const lines = screen.getByTestId('studio-tco-lines');
    const maintenance = within(lines).getByText(/Cargo de mantenimiento de la plataforma/).closest('div');
    expect(plain(maintenance?.textContent)).toContain('0,00 €');
    expect(document.body.textContent).not.toMatch(/desactivad/i);
    expect(plain(screen.getByTestId('studio-goal').textContent)).toBe('5.890,00 €');
    expect(plain(screen.getByTestId('studio-gateway-formula').textContent)).toContain('Suma cuadrada: 5.610,00 € + 184,40 € + 0,00 € + 95,60 € = 5.890,00 €');
  });

  it('cambiar el presupuesto recalcula la pizarra en vivo', async () => {
    const user = userEvent.setup();
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    const field = screen.getByLabelText('Presupuesto del proveedor (€)');
    await user.clear(field);
    await user.type(field, '1000');
    // 1.000 + 1.300 de instalación = 2.300 € + 10 % = 2.530 €; 1.000 € exentos; resto 1.530 € al 5 % = 76,50 €.
    expect(plain(screen.getByTestId('studio-tco-lines').textContent)).toContain('76,50 €');
    expect(plain(screen.getByTestId('studio-goal').textContent)).toMatch(/^2\.6\d\d,00 €$/);
  });

  it('un importe mal escrito se avisa junto al campo y conserva el valor anterior', async () => {
    const user = userEvent.setup();
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    const field = screen.getByLabelText('Presupuesto del proveedor (€)');
    await user.clear(field);
    await user.type(field, 'doce');
    // Mientras se teclea no se grita («12,» es un importe a medias): el aviso sale al salir del campo.
    expect(screen.queryByText('Escribid un importe válido, por ejemplo 1.250,50')).not.toBeInTheDocument();
    await user.tab();
    expect(await screen.findByText('Escribid un importe válido, por ejemplo 1.250,50')).toBeInTheDocument();
    expect(field).toHaveAttribute('aria-invalid', 'true');
  });

  it('el candado semántico avisa en vivo al escribir «ventiladores» en una categoría al 0 %', async () => {
    const user = userEvent.setup();
    renderWithIntl(<StudioWorkbench {...props(budget({ category: 'Comunidad y Viajes', title: 'Excursión', description: 'Autocar' }))} />);
    expect(screen.queryByTestId('studio-lock-alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('studio-badge')).toHaveTextContent('Categoría al 0 % de comisión');
    const title = screen.getByLabelText('Título de la iniciativa o del evento');
    await user.clear(title);
    await user.type(title, 'Ventiladores para el comedor');
    const alert = await screen.findByTestId('studio-lock-alert');
    expect(alert).toHaveTextContent('ventiladores');
    expect(screen.getByTestId('studio-badge')).not.toHaveTextContent('0 %');
  });

  it('publicar pide confirmación y manda al servidor la meta que se aceptó, no una cifra calculada por el navegador', async () => {
    const user = userEvent.setup();
    mocks.publish.mockResolvedValue({ status: 'PUBLISHED', initiativeId: 7 });
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    await user.click(screen.getByTestId('studio-publish'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('5.890,00');
    // Sprint 5.18 (decisión 87): las condiciones en euros y la casilla obligatoria; sin marcarla no se publica.
    const terms = within(dialog).getByTestId('studio-tariff-terms');
    expect(terms).toHaveTextContent('Condiciones económicas de esta campaña');
    expect(plain(within(terms).getByTestId('studio-terms-total').textContent)).toContain('Total para KORUM y la pasarela de pago');
    expect(screen.getByTestId('studio-confirm-publish')).toBeDisabled();
    expect(mocks.publish).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('tariff-acceptance-check'));
    // Sprint 5.19 (decisión 150): falta el compromiso de destinar lo recaudado solo a lo que describe la campaña; sin él tampoco se publica.
    expect(screen.getByTestId('studio-confirm-publish')).toBeDisabled();
    expect(screen.getByTestId('purpose-commitment')).toHaveTextContent('Nos comprometemos a destinar lo recaudado solo a lo que describe esta campaña.');
    await user.click(screen.getByTestId('purpose-commitment-check'));
    await user.click(screen.getByTestId('studio-confirm-publish'));
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const [slug, payload] = mocks.publish.mock.calls[0]!;
    expect(slug).toBe('cervantes');
    expect(payload).not.toHaveProperty('exemptCommitment');
    expect(payload).toMatchObject({ expectedGoalCents: 589_000, tariffAccepted: true, purposeCommitment: true, expectedTerms: { kind: 'BUDGET', goalCents: 589_000 }, draft: { initiativeId: 7, costMatCents: 380_000 } });
    expect(Object.keys(payload.draft)).not.toContain('goalCents');
    expect(mocks.replace).toHaveBeenCalledWith('/panel/cervantes/estudio?iniciativa=7&publicada=1');
  });

  it('si los cupos cambiaron mientras tanto, el error se explica y la pizarra se refresca', async () => {
    const user = userEvent.setup();
    mocks.publish.mockResolvedValue({ status: 'ERROR', reason: 'STALE_BOARD', detail: [], initiativeId: 7 });
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    await user.click(screen.getByTestId('studio-publish'));
    await user.click(screen.getByTestId('tariff-acceptance-check'));
    await user.click(screen.getByTestId('purpose-commitment-check'));
    await user.click(screen.getByTestId('studio-confirm-publish'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Las cifras de la campaña han cambiado');
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it('las condiciones: solo suma lo que suma, lo exento va aparte, el botón dice por qué no se puede y el tabulador no sale de la confirmación (Sprint 5.18)', async () => {
    const user = userEvent.setup();
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    await user.click(screen.getByTestId('studio-publish'));
    const terms = screen.getByTestId('studio-tariff-terms');
    expect(within(terms).getByRole('heading', { name: 'Condiciones económicas de esta campaña' })).toBeInTheDocument();
    // Lo que va sin comisión no está en la lista que suma el total.
    expect(within(terms).queryByTestId('studio-terms-exempt')).not.toBeInTheDocument();
    expect(plain(within(terms).getByTestId('studio-terms-note-exempt').textContent)).toContain('1.000,00 € de la meta van sin comisión');
    const hint = screen.getByTestId('studio-confirm-hint');
    expect(screen.getByTestId('studio-confirm-publish')).toHaveAttribute('aria-describedby', hint.id);
    expect(hint).toHaveTextContent('marcad la casilla de las condiciones económicas y la del compromiso');
    await user.click(screen.getByTestId('tariff-acceptance-check'));
    expect(screen.getByTestId('studio-confirm-hint')).toBeInTheDocument();
    await user.click(screen.getByTestId('purpose-commitment-check'));
    expect(screen.queryByTestId('studio-confirm-hint')).not.toBeInTheDocument();
    // Del último botón, el tabulador vuelve al primero de la confirmación.
    screen.getByRole('button', { name: 'No, seguir editando' }).focus();
    await user.tab();
    expect(screen.getByRole('alertdialog')).toContainElement(document.activeElement as HTMLElement);
  });

  it('si KORUM cambió sus tarifas mientras tanto, lo dice, refresca la pizarra y pide volver a aceptar (Sprint 5.18)', async () => {
    const user = userEvent.setup();
    mocks.publish.mockResolvedValue({ status: 'ERROR', reason: 'TARIFF_CHANGED', detail: [], initiativeId: 7 });
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    await user.click(screen.getByTestId('studio-publish'));
    await user.click(screen.getByTestId('tariff-acceptance-check'));
    await user.click(screen.getByTestId('purpose-commitment-check'));
    await user.click(screen.getByTestId('studio-confirm-publish'));
    expect(await screen.findByRole('alert')).toHaveTextContent('KORUM ha cambiado sus tarifas');
    expect(mocks.refresh).toHaveBeenCalled();
    await user.click(screen.getByTestId('studio-publish'));
    expect(screen.getByTestId('tariff-acceptance-check')).not.toBeChecked();
    expect(screen.getByTestId('studio-confirm-publish')).toBeDisabled();
  });

  it('sin los documentos del titular verificados no se publica y se enlaza a los documentos', () => {
    renderWithIntl(<StudioWorkbench {...props(budget(), { context: { ...CONTEXT, kybVerified: false } })} />);
    expect(screen.getByTestId('studio-publish')).toBeDisabled();
    const link = within(screen.getByTestId('studio-blockers')).getByRole('link', { name: 'Ir a los documentos' });
    expect(link).toHaveAttribute('href', '/panel/cervantes/ajustes#documentos');
  });

  it('con la campaña ya recaudando solo se pueden tocar la descripción y el reto; el presupuesto queda bloqueado', () => {
    const stored = { status: 'FUNDRAISING', walletEscrowId: 'WLT-ESC-AAAAAA', raisedCents: 1000, goalCents: 587_400, maintFeeCents: 0, defaultExemptAppliedCents: 100_000, medalExemptAppliedCents: 0, referralExemptAppliedCents: 0, bracketRateAppliedBps: 400, bracketFeeCents: 18_440, gatewayFeeCents: 7960, gatewayVatOnTop: false, absorbsGatewayCostByKorum: false };
    renderWithIntl(<StudioWorkbench {...props(budget(), { lock: 'SOFT', stored })} />);
    expect(screen.getByLabelText('Presupuesto del proveedor (€)')).toBeDisabled();
    expect(screen.getByLabelText('Título de la iniciativa o del evento')).toBeDisabled();
    expect(screen.getByLabelText('Descripción')).toBeEnabled();
    expect(screen.queryByTestId('studio-publish')).not.toBeInTheDocument();
    expect(screen.getByTestId('studio-save')).toBeInTheDocument();
    expect(screen.getByTestId('studio-poster-link')).toHaveAttribute('href', '/panel/cervantes/estudio/7/cartel');
    expect(plain(screen.getByTestId('studio-goal').textContent)).toBe('5.874,00 €');
  });

  it('en catalán y en inglés los textos salen de sus catálogos', () => {
    const { unmount } = renderWithIntl(<StudioWorkbench {...props(budget())} />, 'ca');
    expect(screen.getByText('Auditoria interna de l’entitat')).toBeInTheDocument();
    unmount();
    renderWithIntl(<StudioWorkbench {...props(budget())} />, 'en');
    expect(screen.getByText('The organisation’s internal audit')).toBeInTheDocument();
    expect(plain(screen.getByTestId('studio-goal').textContent)).toBe('€5,890.00');
  });
});

describe('QA-S01 · cartel A4 y plantillas', () => {
  it('el cartel enseña el título y el mensaje que escribe la entidad, el QR real y la dirección impresa', async () => {
    const user = userEvent.setup();
    renderWithIntl(
      <PosterConfigurator
        logoSrc="/api/files/public/abc"
        walletId="WLT-ESC-AAAAAA"
        qrSvg='<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>'
        qrPng="data:image/png;base64,AAAA"
        displayUrl="korum.es/cervantes/iniciativas/7"
        defaultTitle="¡Súmate!"
        defaultMessage="Escanea el código"
        contentLang="es"
        sheet={{ label: 'Cartel A4 para imprimir', platform: 'KORUM', payments: 'Pagos con PAYCOMET', withKorum: 'CEIP Cervantes × KORUM', qrLabel: 'Código QR', guarantee: 'Hucha WLT-ESC-AAAAAA' }}
      />
    );
    expect(screen.getByTestId('poster-title')).toHaveTextContent('¡Súmate!');
    const title = screen.getByLabelText('Título del cartel');
    await user.clear(title);
    await user.type(title, 'Mejoremos el patio');
    expect(screen.getByTestId('poster-title')).toHaveTextContent('Mejoremos el patio');
    expect(screen.getByTestId('poster-url')).toHaveTextContent('korum.es/cervantes/iniciativas/7');
    expect(screen.getByTestId('poster-qr').querySelector('svg')).not.toBeNull();
    expect(screen.getByTestId('poster-logo')).toHaveAttribute('src', '/api/files/public/abc');
    expect(screen.getByTestId('poster-download-qr')).toHaveAttribute('href', 'data:image/png;base64,AAAA');
    expect(screen.getByTestId('poster-sheet')).toHaveAttribute('lang', 'es');
    // La hoja no menciona «Escrow», un banco ni importes (Regla 03 §4).
    expect(screen.getByTestId('poster-sheet').textContent).not.toMatch(/escrow|banco/i);
  });

  it('sin logotipo, el cartel sale sin icono', () => {
    renderWithIntl(<PosterConfigurator logoSrc={null} walletId="W" qrSvg="<svg></svg>" qrPng="data:" displayUrl="x" defaultTitle="T" defaultMessage="M" contentLang="es" sheet={{ label: 'l', platform: 'p', payments: 'pp', withKorum: 'w', qrLabel: 'q', guarantee: 'g' }} />);
    expect(screen.queryByTestId('poster-logo')).not.toBeInTheDocument();
  });

  it('cada plantilla tiene su ilustración SVG decorativa', () => {
    for (const template of CAMPAIGN_TEMPLATES) {
      const { container, unmount } = renderWithIntl(<TemplateArt kind={template.illustration} />);
      const svg = container.querySelector('svg');
      expect(svg, template.key).not.toBeNull();
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      unmount();
    }
  });
});

describe('Sprint 5.25b · Estudio más fácil (R-18, R-19)', () => {
  const item = (id: number, status: string) => ({ id, walletEscrowId: `WLT-ESC-${id}`, title: `Campaña ${id}`, format: 'BUDGET' as const, ticketSubtype: null, status });

  it('un solo «Nueva…» con los tres formatos, y las campañas en marcha primero', async () => {
    renderWithIntl(await StudioPicker({ locale: 'es', orgSlug: 'cervantes', vertical: 'SCHOOL', canCreate: true, maxDrafts: 20, initiatives: [item(4, 'CLOSED'), item(3, 'BUDGETING'), item(2, 'FUNDRAISING'), item(1, 'GOAL_REACHED')] }));
    const menu = screen.getByTestId('studio-new-menu');
    expect(menu).not.toHaveAttribute('open');
    expect(within(menu).getAllByRole('link', { hidden: true })).toHaveLength(3);
    expect(within(screen.getByTestId('studio-existing')).getAllByRole('listitem').map((row) => row.textContent?.match(/Campaña (\d)/)?.[1])).toEqual(['2', '1', '3', '4']);
  });

  it('el reto va plegado, dice si está activado y no se cierra al escribir un premio propio', async () => {
    const user = userEvent.setup();
    renderWithIntl(<StudioWorkbench {...props(budget({ rewardEnabled: true }))} />);
    const reward = screen.getByTestId('studio-reward');
    expect(reward).not.toHaveAttribute('open');
    expect(reward).toHaveTextContent('Activado');
    await user.click(reward.querySelector('summary')!);
    await user.selectOptions(screen.getByLabelText('Premio del reto'), 'CUSTOM');
    const own = screen.getAllByLabelText('Premio del reto')[1]!;
    await user.type(own, 'Tarde de juegos');
    expect(own).toHaveValue('Tarde de juegos');
    expect(screen.getByTestId('studio-reward')).toHaveAttribute('open');
  });

  it('la orientación de meta sale con el presupuesto escrito y no con la campaña ya publicada', () => {
    renderWithIntl(<StudioWorkbench {...props(budget())} />);
    expect(plain(screen.getByTestId('studio-goal-guide').textContent)).toContain('harían falta unas 236 aportaciones');
  });

  it('con los importes bloqueados no orienta sobre la meta', () => {
    renderWithIntl(<StudioWorkbench {...props(budget(), { lock: 'SOFT' })} />);
    expect(screen.queryByTestId('studio-goal-guide')).not.toBeInTheDocument();
  });
});
