import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { HeldRefundReview } from '@/components/admin/held-refund-review';
import { HeldRefunds } from '@/components/admin/held-refunds';
import { ToastProvider } from '@/components/ui/toast-provider';
import type { HeldRefundView } from '@/services/admin/held-refunds.service';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * QA-PAY23 (Sprint 5.19c, N27) · Devoluciones parciales retenidas en la consola: la tarjeta con lo que hace falta para revisarlas con PAYCOMET, por qué no se puede
 * hacer algo, y el formulario (salida y nota) que llama a la acción del servidor.
 */

const reviewAction = vi.fn();
vi.mock('@/app/[locale]/(superadmin)/admin/contracargos/actions', () => ({ reviewHeldRefundAction: (payload: unknown) => reviewAction(payload) }));
const refresh = vi.fn();
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children }: { href: unknown; children: ReactNode }) => <a href={typeof href === 'string' ? href : '/acceso/doble-factor'}>{children}</a>,
  useRouter: () => ({ refresh })
}));

vi.mock('next-intl/server', async () => {
  const { createTranslator, createFormatter } = await import('next-intl');
  const catalogs = { es: (await import('../../messages/es.json')).default, ca: (await import('../../messages/ca.json')).default, en: (await import('../../messages/en.json')).default };
  return {
    getTranslations: async ({ locale, namespace }: { locale: 'es' | 'ca' | 'en'; namespace: string }) => createTranslator({ locale, messages: catalogs[locale], namespace: namespace as never }),
    getFormatter: async ({ locale }: { locale: string }) => createFormatter({ locale, timeZone: 'Europe/Madrid' })
  };
});

const item = (overrides: Partial<HeldRefundView> = {}): HeldRefundView => ({
  contributionId: 31,
  paycometOrder: 'KV000031',
  organizationName: 'AMPA Sol',
  initiativeId: 7,
  initiativeTitle: 'Fichas de la feria',
  reason: 'VOUCHER_VALIDITY_SHORTENED',
  status: 'ON_HOLD',
  vouchers: 3,
  amountCents: 646,
  escrowCents: 600,
  chargedCents: 861,
  createdAt: '2026-12-01T09:00:00.000Z',
  notices: [{ kind: 'CHARGEBACK', amountCents: 861, matches: true, receivedAt: '2026-12-01T10:00:00.000Z' }],
  outcomes: ['CANCELLED'],
  blocks: { RELEASED: 'NOTICE_PENDING' },
  none: null,
  ...overrides
});

describe('QA-PAY23 · tarjetas de las devoluciones retenidas', () => {
  it('enseña qué se iba a devolver, el aviso que espera y por qué no se puede liberar; solo ofrece anularla', async () => {
    renderWithIntl(<ToastProvider>{(await HeldRefunds({ items: [item()], locale: 'es' })) as never}</ToastProvider>);
    const card = screen.getByTestId('held-refund-31');
    expect(card).toHaveTextContent('3 vales sin gastar');
    expect(card).toHaveTextContent('6,46');
    expect(screen.getByTestId('held-refund-notices-31')).toHaveTextContent('Contracargo');
    expect(screen.getByTestId('held-refund-block-31-RELEASED')).toHaveTextContent('devolvería el dinero dos veces');
    expect(screen.queryByTestId('held-refund-outcome-31-RELEASED')).toBeNull();
    expect(screen.getByTestId('held-refund-outcome-31-CANCELLED')).toBeTruthy();
  });

  it('una que no se resuelve aquí lo dice y no enseña el formulario; sin ninguna, lo dice', async () => {
    const { unmount } = renderWithIntl(<ToastProvider>{(await HeldRefunds({ items: [item({ status: 'REFUNDED', outcomes: [], blocks: {}, none: 'ALREADY_REFUNDED' })], locale: 'es' })) as never}</ToastProvider>);
    expect(screen.getByTestId('held-refund-blocked-31')).toHaveTextContent('compruébalo con PAYCOMET');
    expect(screen.queryByTestId('held-refund-review-31')).toBeNull();
    unmount();
    renderWithIntl((await HeldRefunds({ items: [], locale: 'es' })) as never);
    expect(screen.getByTestId('held-refunds-empty')).toBeTruthy();
  });

  it('un aviso que no es por el cobro entero se marca y no se ofrece nada; la gestión de Mi Hucha dice que vuelve a los ingresos de KORUM', async () => {
    const unmatched = item({ notices: [{ kind: 'CHARGEBACK', amountCents: 500, matches: false, receivedAt: '2026-12-01T10:00:00.000Z' }], outcomes: [], blocks: {}, none: 'NOTICE_UNMATCHED' });
    const { unmount } = renderWithIntl(<ToastProvider>{(await HeldRefunds({ items: [unmatched], locale: 'es' })) as never}</ToastProvider>);
    expect(screen.getByTestId('held-refund-notices-31')).toHaveTextContent('no es por el cobro entero');
    expect(screen.getByTestId('held-refund-blocked-31')).toHaveTextContent('no se puede asentar');
    unmount();
    renderWithIntl(<ToastProvider>{(await HeldRefunds({ items: [item({ reason: 'PLEDGE_FEE_WITHDRAWAL', vouchers: 0, escrowCents: 0 })], locale: 'es' })) as never}</ToastProvider>);
    fireEvent.click(screen.getByTestId('held-refund-outcome-31-CANCELLED'));
    expect(screen.getByText(/devuelve la gestión a los ingresos de KORUM/)).toBeTruthy();
  });

  it('en catalán y en inglés también tiene sus textos', async () => {
    for (const [locale, word] of [['ca', 'Retrocessió'], ['en', 'Chargeback']] as const) {
      const { unmount } = renderWithIntl(<ToastProvider>{(await HeldRefunds({ items: [item()], locale })) as never}</ToastProvider>, locale);
      expect(screen.getByTestId('held-refund-notices-31')).toHaveTextContent(word);
      unmount();
    }
  });
});

describe('QA-PAY23 · formulario de la revisión', () => {
  const mount = () =>
    renderWithIntl(
      <ToastProvider>
        <HeldRefundReview contributionId={31} outcomes={['RELEASED', 'CANCELLED']} noticeCount={1} pledge={false} />
      </ToastProvider>
    );

  it('exige la nota, avisa de que anular asienta el aviso y envía solo la salida y la nota limpia', async () => {
    reviewAction.mockResolvedValueOnce({ status: 'DONE', outcome: 'CANCELLED', noticesSettled: 1 });
    mount();
    fireEvent.click(screen.getByTestId('held-refund-outcome-31-CANCELLED'));
    expect(screen.getByText(/se asienta el aviso/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('held-refund-submit-31'));
    expect(screen.getByText('Escribe al menos 20 caracteres.')).toBeTruthy();
    expect(reviewAction).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('held-refund-note-31'), { target: { value: '  Revisado con PAYCOMET: contracargo real.  ' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('held-refund-submit-31'));
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(reviewAction).toHaveBeenCalledWith({ contributionId: 31, review: { outcome: 'CANCELLED', note: 'Revisado con PAYCOMET: contracargo real.' } });
  });

  it('si el aviso no se pudo asentar lo dice sin ofrecer recargar; si caducó el segundo factor, con su enlace', async () => {
    reviewAction.mockResolvedValueOnce({ status: 'REJECTED', reason: 'NOTICE_FAILED', block: null });
    mount();
    fireEvent.click(screen.getByTestId('held-refund-outcome-31-CANCELLED'));
    fireEvent.change(screen.getByTestId('held-refund-note-31'), { target: { value: 'Revisado con PAYCOMET: contracargo real.' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('held-refund-submit-31'));
    });
    expect(await screen.findByText(/no se ha cambiado nada/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Recargar' })).toBeNull();
    reviewAction.mockResolvedValueOnce({ status: 'REAUTH_REQUIRED' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('held-refund-submit-31'));
    });
    expect(await screen.findByText(/hace falta volver a pasar el segundo factor/)).toBeTruthy();
    expect(screen.getByText('Volver a pasar el segundo factor')).toBeTruthy();
  });
});
