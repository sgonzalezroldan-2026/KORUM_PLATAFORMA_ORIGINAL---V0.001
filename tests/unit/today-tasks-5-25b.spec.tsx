import { screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PanelNav } from '@/components/panel/panel-nav';
import { TodayTasks } from '@/components/panel/today-tasks';
import { sortTodayTasks, todayTaskHref, type TodayTask } from '@/core/panel/today-tasks';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  usePathname: () => '/panel/cervantes'
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('../../messages/es.json')).default;
  return { getTranslations: async ({ locale, namespace }: { locale: string; namespace: string }) => createTranslator({ locale, messages, namespace: namespace as never }) };
});

const plain = (text: string | null | undefined) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ');

const tasks: TodayTask[] = [
  { kind: 'PHOTOS', count: 2, title: null },
  { kind: 'CLOSING_SOON', initiativeId: 7, title: 'Toldos', daysLeft: 3, missingCents: 25_000 },
  { kind: 'SIGN', what: 'PAYOUT', targetId: 4, title: 'Pizarras' },
  { kind: 'EXPIRED_DECIDE', initiativeId: 9, title: 'Huerto', daysLeft: 1 },
  { kind: 'SPONSORS', count: 2, daysLeft: 0 }
];

describe('«Hoy toca»: orden y destinos', () => {
  it('plazos y dinero primero; dentro del mismo tipo, lo que antes caduca', () => {
    expect(sortTodayTasks(tasks).map((task) => task.kind)).toEqual(['EXPIRED_DECIDE', 'SIGN', 'CLOSING_SOON', 'SPONSORS', 'PHOTOS']);
    const two: TodayTask[] = [
      { kind: 'CLOSING_SOON', initiativeId: 1, title: 'a', daysLeft: 5, missingCents: 1 },
      { kind: 'CLOSING_SOON', initiativeId: 2, title: 'b', daysLeft: 2, missingCents: 1 }
    ];
    expect(sortTodayTasks(two).map((task) => ('initiativeId' in task ? task.initiativeId : 0))).toEqual([2, 1]);
  });

  it('cada tarea lleva a donde se hace; la que se cierra, a su ficha pública para compartirla', () => {
    expect(todayTaskHref(tasks[1]!, 'cervantes')).toBe('/cervantes/iniciativas/7');
    expect(todayTaskHref(tasks[2]!, 'cervantes')).toBe('/panel/cervantes/liquidaciones');
    expect(todayTaskHref({ kind: 'SIGN', what: 'IDEA', targetId: 1, title: 'x' }, 'cervantes')).toBe('/panel/cervantes/aprobaciones');
    expect(todayTaskHref({ kind: 'SIGN', what: 'FUND', targetId: 1, title: 'FA-1' }, 'cervantes')).toBe('/panel/cervantes/fondo');
    expect(todayTaskHref({ kind: 'DOCUMENTS', rejected: false }, 'cervantes')).toBe('/panel/cervantes/ajustes#documentos');
    expect(todayTaskHref({ kind: 'SPONSORS', count: 1, daysLeft: 3 }, 'cervantes')).toBe('/panel/cervantes/aprobaciones#comercios');
  });
});

describe('«Hoy toca»: la pantalla', () => {
  it('una línea por tarea con su botón, en el orden recibido y con cifras y plurales', async () => {
    renderWithIntl((await TodayTasks({ locale: 'es', orgSlug: 'cervantes', tasks: sortTodayTasks(tasks), suspended: false }))!);
    expect(screen.getByRole('heading', { name: 'Hoy toca' })).toBeInTheDocument();
    const lines = screen.getAllByRole('listitem').map((item) => plain(item.textContent));
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain('«Huerto» venció sin llegar a la meta');
    expect(lines[0]).toContain('Queda 1 día contando hoy');
    expect(lines[1]).toContain('Falta tu firma para cobrar lo recaudado de «Pizarras».');
    expect(lines[2]).toContain('«Toldos» se cierra dentro de 3 días y le faltan 250,00 €');
    expect(lines[3]).toContain('2 comercios esperan vuestra decisión. El primer plazo acaba hoy: si no decidís, ese comercio queda admitido.');
    expect(lines[4]).toContain('Faltan las fotos del «Después» de 2 campañas.');
    const first = within(screen.getByTestId('today-task-EXPIRED_DECIDE')).getByRole('link');
    expect(first).toHaveAttribute('href', '/panel/cervantes/vencidas');
    // El nombre accesible del botón dice de qué tarea es: dos «Decidir» seguidos no se distinguirían.
    expect(plain(first.textContent)).toContain('Decidir: «Huerto»');
  });

  it('sin nada pendiente dice «Todo al día»', async () => {
    renderWithIntl((await TodayTasks({ locale: 'es', orgSlug: 'cervantes', tasks: [], suspended: false }))!);
    expect(screen.getByRole('heading', { name: 'Todo al día' })).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('suspendida y sin tareas no dice «Todo al día»', async () => {
    expect(await TodayTasks({ locale: 'es', orgSlug: 'cervantes', tasks: [], suspended: true })).toBeNull();
  });
});

describe('menú del panel (R-12)', () => {
  const links = () => screen.getAllByRole('link').map((link) => link.textContent);

  it('ordenado por uso, sin «Campañas vencidas» ni «Fondo de actividades» vacíos', () => {
    renderWithIntl(<PanelNav orgSlug="cervantes" hideExpired hideFund />);
    expect(links()).toEqual(['Cuadro de mandos', 'Aprobaciones', 'Estudio', 'Liquidaciones', 'Taquilla y portería', 'Logros', 'Memoria', 'Soporte', 'Ajustes', 'Registro de actividad']);
  });

  it('con contenido vuelven tras Liquidaciones y sus direcciones no cambian', () => {
    renderWithIntl(<PanelNav orgSlug="cervantes" />);
    const all = links();
    expect(all.slice(3, 6)).toEqual(['Liquidaciones', 'Campañas vencidas', 'Fondo de actividades']);
    expect(screen.getByRole('link', { name: 'Campañas vencidas' })).toHaveAttribute('href', '/panel/cervantes/vencidas');
    expect(screen.getByRole('link', { name: 'Fondo de actividades' })).toHaveAttribute('href', '/panel/cervantes/fondo');
  });
});
