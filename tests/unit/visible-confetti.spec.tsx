import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VisibleConfetti } from '@/components/panel/visible-confetti';

// El confeti vive junto a la pantalla de vuelta del pago, que usa la navegación con idioma: aquí no hace falta.
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

/** Confeti de la celebración de una medalla (Sprint 5.18a, revisión de experiencia): cae cuando el mensaje entra en pantalla, una sola vez. */

type Callback = (entries: Array<{ isIntersecting: boolean }>) => void;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('confeti que espera a verse', () => {
  it('no cae mientras el mensaje está fuera de pantalla; cae al entrar y deja de observar', () => {
    let callback: Callback = () => undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(handler: Callback) {
          callback = handler;
        }
        observe() {}
        disconnect = disconnect;
      }
    );
    const { container } = render(<VisibleConfetti />);
    expect(container.querySelectorAll('.korum-confetti')).toHaveLength(0);

    act(() => callback([{ isIntersecting: false }]));
    expect(container.querySelectorAll('.korum-confetti')).toHaveLength(0);

    act(() => callback([{ isIntersecting: true }]));
    expect(container.querySelectorAll('.korum-confetti').length).toBeGreaterThan(0);
    expect(disconnect).toHaveBeenCalled();
    // Es decorativo: no se anuncia.
    expect(container.querySelector('[aria-hidden="true"] .korum-confetti')).not.toBeNull();
  });

  it('sin IntersectionObserver cae igualmente, en el siguiente fotograma', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const { container } = render(<VisibleConfetti />);
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    });
    expect(container.querySelectorAll('.korum-confetti').length).toBeGreaterThan(0);
  });
});
