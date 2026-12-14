import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportTicketCard } from '@/components/panel/support-ticket-card';
import type { InboxTicket } from '@/repositories/support-inbox.repository';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * Sprint 5.24b · La tarjeta de una petición de retirar una imagen en el panel (N153): la pregunta «no habéis cambiado ninguna imagen» no convive con la de
 * resolver, y «Todavía no» deja el formulario como estaba antes de decir que se había retirado.
 */
const answer = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/soporte/actions', () => ({ answerTicketAction: answer }));

const TICKET: InboxTicket = {
  ticketCode: 'TCK-AAAAAA',
  topic: 'IMAGE_REMOVAL',
  subject: 'Foto del patio',
  message: 'Mi hija sale en la foto del patio.',
  status: 'OPEN',
  messages: [],
  canNotify: true,
  createdAt: '2026-12-14T08:00:00.000Z',
  resolvedAt: null,
  reopenedAt: null
};

const card = () => renderWithIntl(<ul><SupportTicketCard orgSlug="cervantes" ticket={TICKET} canAct now="2026-12-14T09:00:00.000Z" /></ul>);

/** Marca la imagen como retirada y resuelve sin responder hasta que el servidor pregunta. */
async function askedByServer(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('checkbox', { name: 'Hemos retirado la imagen' }));
  await user.click(screen.getByRole('button', { name: /^Resolver sin responder/ }));
  await user.click(screen.getByRole('button', { name: 'Sí, resolver sin responder' }));
  await screen.findByTestId('support-unchanged-confirm');
}

describe('Sprint 5.24b · petición de retirar una imagen sin ningún cambio', () => {
  beforeEach(() => {
    answer.mockReset();
    answer.mockResolvedValue({ status: 'REJECTED', reason: 'NO_IMAGE_CHANGES' });
  });

  it('volver a pulsar «resolver» quita la pregunta anterior: nunca hay dos a la vez', async () => {
    const user = userEvent.setup();
    card();
    await askedByServer(user);
    await user.click(screen.getByRole('button', { name: /^Resolver sin responder/ }));
    expect(screen.queryByTestId('support-unchanged-confirm')).toBeNull();
    expect(screen.getByTestId('support-resolve-confirm')).toBeInTheDocument();
  });

  it('«Todavía no» desmarca la casilla y le devuelve el foco', async () => {
    const user = userEvent.setup();
    card();
    await askedByServer(user);
    await user.click(screen.getByRole('button', { name: 'Todavía no' }));
    const box = screen.getByRole('checkbox', { name: 'Hemos retirado la imagen' });
    expect(box).not.toBeChecked();
    expect(box).toHaveFocus();
    expect(screen.queryByTestId('support-unchanged-confirm')).toBeNull();
  });
});
