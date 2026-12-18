import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CourseChallengeCard } from '@/components/portal/course-challenge-card';
import { PublicBreakdown, TicketDetails } from '@/components/portal/detail-sections';
import { InitiativeCard } from '@/components/portal/initiative-card';
import { InitiativeCatalog } from '@/components/portal/initiative-catalog';
import { buildShareUrl } from '@/core/public/whatsapp';
import { ToastProvider } from '@/components/ui/toast-provider';
import { buildCourseChallenge, orderedGroupNames } from '@/core/public/course-challenge';
import type { InitiativeCardData } from '@/core/public/view-model';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  )
}));

beforeAll(() => {
  // jsdom no implementa el diálogo modal: basta con marcarlo abierto para comprobar el contenido.
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});

const card = (overrides: Partial<InitiativeCardData> = {}): InitiativeCardData => ({
  id: 1,
  format: 'BUDGET',
  subtype: null,
  voucher: null,
  title: 'Ventiladores para las aulas',
  category: 'Infraestructura',
  stage: 'Primaria',
  pct: 37,
  daysLeft: 10,
  raisedCents: 150_000,
  goalCents: 400_000,
  ticketsSold: 0,
  ticketMax: 0,
  ticketsAvailable: 0,
  ticketPriceCents: 0,
  ticketBuyerCents: 0,
  contributions: 12,
  achieved: false,
  closed: false,
  surpassed: false,
  closesAtIso: '2026-12-15T22:59:59.999Z',
  paymentsClosed: false,
  lessThanADay: false,
  matching: false,
  zeroCommission: false,
  socialReviewed: false,
  coverFileId: null,
  ...overrides
});

const TICKETS = card({ id: 2, format: 'TICKETING', subtype: 'EVENT', title: 'Fiesta de primavera', category: 'Taquilla', stage: 'Todo el centro', pct: 25, ticketsSold: 50, ticketMax: 200, ticketsAvailable: 150, ticketPriceCents: 500, ticketBuyerCents: 555, daysLeft: 3 });

function renderCatalog(cards: InitiativeCardData[]) {
  return renderWithIntl(
    <ToastProvider>
      <InitiativeCatalog orgSlug="cervantes" entityName="CEIP Cervantes" cards={cards} urls={Object.fromEntries(cards.map((item) => [item.id, `https://korum.example/cervantes/iniciativas/${item.id}`]))} groups={[{ slug: '3-primaria', name: '3º de Primaria' }]} />
    </ToastProvider>
  );
}

describe('QA-F01 · listado con filtros ocultos', () => {
  it('los filtros están ocultos al cargar y se despliegan con Filtrar', async () => {
    renderCatalog([card(), TICKETS]);
    const toggle = screen.getByRole('button', { name: /Filtrar/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('family-filters-bar')).not.toBeVisible();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('family-filters-bar')).toBeVisible();
  });

  it('muestra un contador con los filtros activos y filtra al instante', async () => {
    renderCatalog([card(), TICKETS]);
    await userEvent.click(screen.getByRole('button', { name: /Filtrar/ }));
    expect(screen.getAllByTestId('initiative-card')).toHaveLength(2);
    await userEvent.selectOptions(screen.getByLabelText('Fecha y avance'), 'TICKETING');
    expect(screen.getAllByTestId('initiative-card')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Filtrar/ })).toHaveTextContent('1');
    expect(screen.getByRole('status')).toHaveTextContent('1 iniciativa');
    await userEvent.selectOptions(screen.getByLabelText('Categoría'), 'Infraestructura');
    expect(screen.queryAllByTestId('initiative-card')).toHaveLength(0);
    expect(screen.getByText('No hay iniciativas con estos filtros')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ver todas las iniciativas abiertas' }));
    expect(screen.getAllByTestId('initiative-card')).toHaveLength(2);
  });

  it('las opciones de los desplegables salen de las campañas abiertas', async () => {
    renderCatalog([card(), TICKETS]);
    await userEvent.click(screen.getByRole('button', { name: /Filtrar/ }));
    const options = within(screen.getByLabelText('Etapa')).getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Todas las etapas', 'Primaria', 'Todo el centro']);
  });

  it('sin campañas abiertas explica qué falta, sin botón de filtros', () => {
    renderCatalog([]);
    expect(screen.getByText('Todavía no hay iniciativas abiertas')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Filtrar/ })).toBeNull();
  });

  it('cada tarjeta tiene su botón de compartir con el título', async () => {
    renderCatalog([card(), TICKETS]);
    await userEvent.click(screen.getByRole('button', { name: 'Compartir Fiesta de primavera' }));
    const dialog = screen.getByRole('dialog', { name: /Compartir en KORUM/ });
    expect(within(dialog).getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('href', expect.stringContaining('https://wa.me/?text='));
    expect(within(dialog).getByRole('link', { name: /WhatsApp/ }).getAttribute('href')).toContain(encodeURIComponent('/cervantes/iniciativas/2'));
    await userEvent.selectOptions(within(dialog).getByLabelText('Compartir con tu grupo'), '3-primaria');
    expect(decodeURIComponent(within(dialog).getByRole('link', { name: /WhatsApp/ }).getAttribute('href') ?? '')).toContain('iniciativas/2?grupo=3-primaria');
  });
});

describe('QA-F02 · tarjeta de iniciativa', () => {
  it('lleva el contador 💛 de aportaciones, la barra accesible y los días que quedan', () => {
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card({ contributions: 1, daysLeft: 1 })} />);
    expect(screen.getByText('1 aportación')).toBeInTheDocument();
    expect(screen.getByText('Queda 1 día')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '37');
    expect(screen.getByRole('progressbar')).toHaveAccessibleName(/Ventiladores para las aulas/);
  });

  it('destaca el Matching 2x y el cero por ciento de comisión solo cuando corresponde', () => {
    const { unmount } = renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card({ matching: true, zeroCommission: true })} />);
    expect(screen.getByText(/Matching 2x/)).toBeInTheDocument();
    expect(screen.getByText(/0 % de comisión de la plataforma/)).toBeInTheDocument();
    unmount();
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card()} />);
    expect(screen.queryByText(/Matching 2x/)).toBeNull();
    expect(screen.queryByText(/comisión/)).toBeNull();
  });

  it('la ficha se abre con el título y el botón de aportar es otro enlace distinto', () => {
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card()} />);
    expect(screen.getByRole('link', { name: /Abrir la ficha de Ventiladores/ })).toHaveAttribute('href', '/cervantes/iniciativas/1');
    expect(screen.getByRole('link', { name: /Aportar ahora/ })).toHaveAttribute('href', '/cervantes/iniciativas/1/aportar');
  });

  it('taquilla: precio, vendidas y disponibles', () => {
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={TICKETS} />);
    // Lo que paga quien compra (precio + gastos de gestión digital), no solo el precio base.
    expect(screen.getByText(/Entrada 5,55 €/)).toBeInTheDocument();
    expect(screen.getByText('50 vendidas · aforo 200')).toBeInTheDocument();
    expect(screen.getByText('150 disponibles')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Comprar entradas/ })).toBeInTheDocument();
  });

  it('una iniciativa completa o cerrada no ofrece aportar', () => {
    const { unmount } = renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card({ achieved: true, pct: 100 })} />);
    expect(screen.queryByRole('link', { name: /Aportar/ })).toBeNull();
    expect(screen.getByText('¡100 % conseguido! Cerrado')).toBeInTheDocument();
    unmount();
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={{ ...TICKETS, achieved: true }} />);
    expect(screen.getByText('Aforo completo · entradas agotadas')).toBeInTheDocument();
  });

  it('en catalán y en inglés los importes y los plurales siguen la lengua', () => {
    const { unmount } = renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card({ contributions: 2, daysLeft: 4 })} />, 'ca');
    expect(screen.getByText('2 aportacions')).toBeInTheDocument();
    expect(screen.getByText('Queden 4 dies')).toBeInTheDocument();
    expect(screen.getByText('1.500,00 € de 4.000,00 €')).toBeInTheDocument();
    unmount();
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card({ contributions: 2, daysLeft: 4 })} />, 'en');
    expect(screen.getByText('2 contributions')).toBeInTheDocument();
    expect(screen.getByText('4 days left')).toBeInTheDocument();
    expect(screen.getByText('€1,500.00 of €4,000.00')).toBeInTheDocument();
  });
});

describe('Regla 03 §6 · el reto se cuenta solo en positivo y un grupo cada vez (decisiones 266 y 267)', () => {
  const names = orderedGroupNames('SCHOOL', null);
  const rows = [
    { groupName: '1º de Primaria', familiesCount: 14 },
    { groupName: '3º de Primaria', familiesCount: 28 },
    { groupName: '1º de ESO', familiesCount: 40 }
  ];
  const lines = buildCourseChallenge(rows, 35, names, { includeEmpty: true });
  const Card = (props: Partial<Parameters<typeof CourseChallengeCard>[0]> = {}) => <CourseChallengeCard lines={lines} rewardText="Tarde de cine" target={35} vertical="SCHOOL" {...props} />;

  it('de entrada, una sola línea de toda la comunidad y cuántos grupos ya ganaron su premio, sin cifras de ningún grupo', () => {
    const { container } = renderWithIntl(<Card />);
    expect(screen.getByText('Ya van 82 aportaciones de 3 cursos')).toBeInTheDocument();
    expect(screen.getByText('🎉 1 curso ya ha desbloqueado su premio')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Tarde de cine/ })).toBeInTheDocument();
    expect(container.querySelector('[data-group]')).toBeNull();
    expect(container.textContent).not.toMatch(/ya suma|1º de ESO ya|28 aportaciones|14 aportaciones/);
    expect(container.textContent).not.toMatch(/€|ranking|último|peor|no han aportado|no ha aportado/i);
  });

  it('el desplegable lleva todos los grupos en el orden de la entidad y solo el elegido está en la página, nunca dos a la vez', async () => {
    const { container } = renderWithIntl(<Card />);
    const select = screen.getByRole('combobox', { name: 'Mira cómo va tu curso' });
    const options = within(select).getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Elige tu curso', ...names]);
    await userEvent.selectOptions(select, '3-primaria');
    expect(screen.getByText('3º de Primaria ya suma 28 aportaciones · reto: 35')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-group]')).toHaveLength(1);
    await userEvent.selectOptions(select, '1-primaria');
    expect(container.querySelectorAll('[data-group]')).toHaveLength(1);
    expect(screen.queryByText(/3º de Primaria ya suma/)).toBeNull();
    expect(screen.getByText('1º de Primaria ya suma 14 aportaciones · reto: 35')).toBeInTheDocument();
    await userEvent.selectOptions(select, '');
    expect(container.querySelector('[data-group]')).toBeNull();
  });

  it('lo que falta: «Faltan N… para «premio»» y «Solo faltan…» solo en la recta final; un grupo conseguido lo celebra', async () => {
    renderWithIntl(<Card />);
    const select = screen.getByRole('combobox');
    await userEvent.selectOptions(select, '1-primaria');
    expect(screen.getByText('Faltan 21 aportaciones para «Tarde de cine»')).toBeInTheDocument();
    expect(screen.queryByText(/Solo falta/)).toBeNull();
    await userEvent.selectOptions(select, '3-primaria');
    expect(screen.getByText('Solo faltan 7 aportaciones')).toBeInTheDocument();
    await userEvent.selectOptions(select, '1-eso');
    expect(screen.getByText('🎉 ¡Reto conseguido!')).toBeInTheDocument();
  });

  it('sin premio, lo que falta se dice sin nombrarlo', async () => {
    renderWithIntl(<Card rewardText={null} />);
    await userEvent.selectOptions(screen.getByRole('combobox'), '1-primaria');
    expect(screen.getByText('Faltan 21 aportaciones para conseguir el reto')).toBeInTheDocument();
  });

  it('un grupo sin nadie se dice en positivo, sin culpar a nadie', async () => {
    const { container } = renderWithIntl(<Card />);
    await userEvent.selectOptions(screen.getByRole('combobox'), '2-primaria');
    expect(screen.getByText('Sé quien abra el marcador de 2º de Primaria: elígelo al aportar.')).toBeInTheDocument();
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.textContent).not.toMatch(/nadie ha|ninguna|no ha/i);
  });

  it('quien llega con el enlace de su grupo lo ve ya abierto, también si aún no suma; un enlace que no existe no abre nada', () => {
    const { container, unmount } = renderWithIntl(<Card initialGroup="3-primaria" />);
    expect(screen.getByRole('combobox')).toHaveValue('3-primaria');
    expect(container.querySelectorAll('[data-group]')).toHaveLength(1);
    unmount();
    const empty = renderWithIntl(<Card initialGroup="2-primaria" />);
    expect(screen.getByText(/Sé quien abra el marcador de 2º de Primaria/)).toBeInTheDocument();
    empty.unmount();
    const unknown = renderWithIntl(<Card initialGroup="<script>" />);
    expect(unknown.container.querySelector('[data-group]')).toBeNull();
    expect(screen.getByRole('combobox')).toHaveValue('');
  });

  it('sin nadie aún, «el reto acaba de empezar» y ni el desplegable', () => {
    renderWithIntl(<CourseChallengeCard lines={buildCourseChallenge([], 35, names, { includeEmpty: true })} rewardText={null} target={35} vertical="SPORTS_CLUB" />);
    expect(screen.getByText('¡El reto acaba de empezar! Elige tu equipo al aportar y serás quien abra su marcador.')).toBeInTheDocument();
    expect(screen.getByText(/Cuando un equipo llega a 35 aportaciones/)).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('el singular y la unidad del vertical se respetan', () => {
    const clubNames = orderedGroupNames('SPORTS_CLUB', null);
    renderWithIntl(<CourseChallengeCard lines={buildCourseChallenge([{ groupName: 'Alevín', familiesCount: 1 }], 35, clubNames, { includeEmpty: true })} rewardText={null} target={35} vertical="SPORTS_CLUB" />);
    expect(screen.getByText('Ya va 1 aportación de 1 equipo')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Mira cómo va tu equipo' })).toBeInTheDocument();
  });

  it('N119 · con la iniciativa cerrada no invita a aportar: todo en pasado, sin «Faltan» ni «Solo faltan» y sin barra de quien no llegó', async () => {
    const { container, unmount } = renderWithIntl(<CourseChallengeCard lines={[]} rewardText={null} target={35} vertical="SCHOOL" closed />);
    expect(screen.getByText('El reto por grupos ya ha terminado. ¡Gracias por seguir de cerca esta iniciativa!')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/Tu aportación|Elige tu|abra el marcador/);
    unmount();
    const closed = renderWithIntl(<Card closed />);
    expect(screen.getByRole('heading', { name: 'Reto colectivo: «Tarde de cine»' })).toBeInTheDocument();
    expect(screen.getByText(/Cada curso que llegaba a 35 aportaciones desbloqueaba el premio/)).toBeInTheDocument();
    expect(screen.getByText('Se sumaron 82 aportaciones de 3 cursos')).toBeInTheDocument();
    expect(screen.getByText('🎉 1 curso desbloqueó su premio')).toBeInTheDocument();
    const select = screen.getByRole('combobox');
    await userEvent.selectOptions(select, '3-primaria');
    expect(screen.getByText('3º de Primaria sumó 28 aportaciones')).toBeInTheDocument();
    expect(closed.container.querySelector('[data-group] [role="progressbar"]')).toBeNull();
    await userEvent.selectOptions(select, '1-eso');
    expect(closed.container.querySelector('[data-group] [role="progressbar"]')).not.toBeNull();
    expect(screen.getByText('🎉 ¡Reto conseguido!')).toBeInTheDocument();
    await userEvent.selectOptions(select, '2-primaria');
    expect(screen.getByText('En 2º de Primaria no hubo aportaciones en este reto.')).toBeInTheDocument();
    expect(closed.container.textContent).not.toMatch(/Faltan|Solo falt|ya suma|desbloqueamos|abra el marcador/);
    closed.unmount();
    renderWithIntl(<CourseChallengeCard lines={[]} rewardText={null} target={35} vertical="SCHOOL" closed />, 'ca');
    expect(screen.getByText('El repte per grups ja ha acabat. Gràcies per seguir de prop aquesta iniciativa!')).toBeInTheDocument();
  });

  it('en catalán y en inglés dice «aportacions» y «contributions», nunca «famílies» ni «families»', async () => {
    const ca = renderWithIntl(<Card />, 'ca');
    expect(screen.getByText('Ja hi ha 82 aportacions de 3 cursos')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox'), '3-primaria');
    expect(screen.getByText('3º de Primaria ja suma 28 aportacions · repte: 35')).toBeInTheDocument();
    // Los nombres de los grupos son de la entidad («Antiguo Alumno / Familiar»): se comprueban solo los textos del reto.
    const own = () => [...document.querySelectorAll('[data-testid="course-challenge"] :is(h2, p, label)')].map((node) => node.textContent).join(' ');
    expect(own()).not.toMatch(/fam[ií]li/i);
    ca.unmount();
    renderWithIntl(<Card />, 'en');
    expect(screen.getByText('82 contributions so far from 3 classes')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox'), '1-primaria');
    expect(screen.getByText('21 more contributions to unlock “Tarde de cine”')).toBeInTheDocument();
    expect(own()).not.toMatch(/famil/i);
  });

  it('el desglose público lista las 4 líneas y el total, con el pie oficial', () => {
    renderWithIntl(<PublicBreakdown breakdown={{ providerCents: 300_000, installCents: 50_000, contingencyCents: 35_000, escrowAndGuaranteeCents: 15_000, realExecutionCents: 385_000, totalGoalCents: 400_000, contingencyBps: 1000 }} />);
    const cents = [...document.querySelectorAll('dd [data-cents]')].map((node) => Number(node.getAttribute('data-cents')));
    expect(cents).toEqual([300_000, 50_000, 35_000, 15_000, 400_000]);
    expect(cents[0]! + cents[1]! + cents[2]! + cents[3]!).toBe(cents[4]);
    expect(screen.getByText(/Reserva de mantenimiento, riesgos y contingencia \(10\s?%\)/)).toBeInTheDocument();
    expect(screen.getByText(/💡 Transparencia total: el importe total ya incluye el coste de la pasarela de pago/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/escrow|banco|propina/i);
  });

  it('la reserva adicional dice quién paga su pasarela: la campaña, o KORUM si la cubre (decisión 174)', () => {
    const breakdown = { providerCents: 300_000, installCents: 50_000, contingencyCents: 35_000, escrowAndGuaranteeCents: 15_000, realExecutionCents: 385_000, totalGoalCents: 400_000, contingencyBps: 1000 };
    const { unmount } = renderWithIntl(<PublicBreakdown breakdown={breakdown} surplus={{ surplusCents: 50_000, costsCents: 3_180, gatewayCovered: false }} />);
    expect(screen.getByTestId('public-breakdown-surplus')).toHaveTextContent(/son la comisión de la plataforma y el coste de la pasarela de esos pagos/);
    unmount();
    renderWithIntl(<PublicBreakdown breakdown={breakdown} surplus={{ surplusCents: 50_000, costsCents: 2_500, gatewayCovered: true }} />);
    const note = screen.getByTestId('public-breakdown-surplus');
    expect(note).toHaveTextContent(/son la comisión de la plataforma; la pasarela de esos pagos la paga KORUM/);
    expect(note).not.toHaveTextContent(/y el coste de la pasarela de esos pagos/);
  });
});

describe('Sprint 5.24b · «reservado» y lo que se descuenta del aforo', () => {
  it('con todas las plazas retenidas por pagos en curso no dice «agotado» y sigue enseñando la hora de cierre', () => {
    renderWithIntl(<InitiativeCard orgSlug="cervantes" card={card({ format: 'TICKETING', achieved: true, heldOnly: true, ticketMax: 200, ticketsSold: 198 })} />);
    expect(screen.getByText('Todas reservadas')).toBeInTheDocument();
    expect(screen.getByTestId('card-closes-at')).toBeInTheDocument();
  });

  it('el desglose de la entrada dice el mantenimiento solo cuando se descuenta', () => {
    const ticket = { mode: 'ADD' as const, priceCents: 500, feeUnitCents: 55, buyerUnitCents: 555, centerUnitCents: 500, venue: null };
    const { unmount } = renderWithIntl(<TicketDetails ticket={{ ...ticket, maintenanceDeducted: true }} />);
    expect(screen.getByText(/mantenimiento de la plataforma/i)).toBeInTheDocument();
    unmount();
    renderWithIntl(<TicketDetails ticket={ticket} />);
    expect(screen.queryByText(/mantenimiento de la plataforma/i)).toBeNull();
  });
});

describe('Compartir', () => {
  it('añade el grupo como parámetro y mantiene la dirección de la ficha', () => {
    expect(buildShareUrl('https://korum.example/cervantes/iniciativas/1', '')).toBe('https://korum.example/cervantes/iniciativas/1');
    expect(buildShareUrl('https://korum.example/cervantes/iniciativas/1', '3-primaria')).toBe('https://korum.example/cervantes/iniciativas/1?grupo=3-primaria');
  });
});
