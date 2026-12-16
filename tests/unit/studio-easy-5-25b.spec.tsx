// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it } from 'vitest';
import es from '../../messages/es.json';
import { StudioGoalGuide } from '@/components/panel/studio-goal-guide';

/** Sprint 5.25b (R-19): la orientación de meta alcanzable. Informa y nunca bloquea. */

afterEach(cleanup);

const plain = (text: string | null) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ');
const guide = (goalCents: number, donationTicketCents: number, lastCampaign: { title: string; contributions: number } | null = null) =>
  render(
    <NextIntlClientProvider locale="es" messages={es}>
      <StudioGoalGuide goalCents={goalCents} context={{ donationTicketCents, lastCampaign }} />
    </NextIntlClientProvider>
  );

describe('orientación de meta alcanzable (R-19)', () => {
  it('dice las aportaciones que hacen falta, redondeando hacia arriba, y las de la última campaña', () => {
    guide(315_200, 2_500, { title: 'Patio verde', contributions: 87 });
    const text = plain(screen.getByTestId('studio-goal-guide').textContent);
    expect(text).toContain('Con aportaciones de 25,00 €, harían falta unas 127 aportaciones.');
    expect(text).toContain('La última campaña que conseguisteis, «Patio verde», tuvo 87 aportaciones.');
  });

  it('sin una campaña terminada solo dice lo que hace falta, y sin meta no dice nada', () => {
    guide(2_500, 2_500);
    expect(plain(screen.getByTestId('studio-goal-guide').textContent)).toBe('Con aportaciones de 25,00 €, haría falta 1 aportación.');
    cleanup();
    guide(0, 2_500);
    expect(screen.queryByTestId('studio-goal-guide')).toBeNull();
  });

  it('usa el mismo importe de referencia que la pizarra: nunca menos de la donación mínima', () => {
    guide(10_000, 100);
    expect(plain(screen.getByTestId('studio-goal-guide').textContent)).toContain('Con aportaciones de 5,00 €, harían falta unas 20 aportaciones.');
  });
});
