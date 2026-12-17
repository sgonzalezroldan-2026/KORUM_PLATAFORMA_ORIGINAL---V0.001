import { screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DocumentQueue } from '@/components/admin/document-queue';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  )
}));

/** La cola de documentos por revisar de la consola (Sprint 5.25d, R-30): los dos casos que el navegador no recorre. */
describe('cola de documentos por revisar', () => {
  it('sin nada pendiente lo dice', () => {
    renderWithIntl(<DocumentQueue items={[]} total={0} />);
    expect(screen.getByTestId('document-queue-empty').textContent).toBe('No hay documentos esperando revisión.');
  });

  it('con más entidades que las que enseña, dice cuántas quedan y lleva al listado', () => {
    renderWithIntl(<DocumentQueue items={[{ id: 'a', name: 'AMPA Sol', submittedAt: null, late: false }]} total={3} />);
    expect(screen.getByText('Hay 2 entidades más.', { exact: false })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Revisar: AMPA Sol' }).getAttribute('href')).toBe('/admin/entidades/a');
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href')).some((href) => href === '/admin/entidades')).toBe(true);
  });
});
