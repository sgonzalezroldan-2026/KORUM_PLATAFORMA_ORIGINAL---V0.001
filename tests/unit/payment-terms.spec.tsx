import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConditionsFacts } from '@/components/legal/conditions-dialog';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { evaluatePricingHealth } from '@/core/finance/pricing-health';
import { loadSeedData } from '@/seed/seed-types';
import { PAYMENT_TERMS_DOCUMENT, sameTerms, sellerKindOf } from '@/core/legal/payment-terms';
import { isIsoDay, madridDay, pledgeWithdrawalDeadline, pledgeWithdrawalLastDay, withinPledgeWithdrawal, withinPledgeWithdrawalOnDay } from '@/core/pledges/pledge-rules';
import { isKeptDonation } from '@/core/tax/kept-donation';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  )
}));

beforeAll(() => {
  // jsdom no desplaza la vista.
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  // jsdom no implementa el diálogo modal: basta con marcarlo abierto para comprobar el contenido.
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

/** QA-LEG06 · QA-PAY12 (Sprint 5.15): reglas puras de la aceptación en el pago y de la regla de los 14 días de Mi Hucha, y la casilla con su ventana. */

describe('Qué condiciones acepta cada pago', () => {
  it('una donación, las de uso; entradas y vales, las suyas; Mi Hucha, las de la aportación mensual', () => {
    expect(PAYMENT_TERMS_DOCUMENT).toEqual({ DONATION: 'terminos', TICKET: 'condiciones-entradas-y-vales', VOUCHER: 'condiciones-entradas-y-vales', PLEDGE: 'condiciones-aportacion-mensual', SPONSOR: 'condiciones-comercios' });
    expect(sameTerms({ version: '2026-11-27', locale: 'es' }, { version: '2026-11-27', locale: 'es' })).toBe(true);
    expect(sameTerms({ version: '2026-11-27', locale: 'ca' }, { version: '2026-11-27', locale: 'es' })).toBe(false);
    expect(sameTerms({ version: '2026-11-20', locale: 'es' }, { version: '2026-11-27', locale: 'es' })).toBe(false);
  });

  it('quién vende: el titular de un colegio y una sociedad mercantil (también una SAD), como empresa; un AMPA, un club, una fundación o una asociación, sin ánimo de lucro', () => {
    expect(sellerKindOf({ legalForm: 'SCHOOL_OWNER', cif: 'R0800001A' })).toBe('COMPANY');
    expect(sellerKindOf({ legalForm: 'SCHOOL_OWNER', cif: null })).toBe('COMPANY');
    expect(sellerKindOf({ legalForm: 'SPORTS_ENTITY', cif: 'A08000001' })).toBe('COMPANY');
    expect(sellerKindOf({ legalForm: 'OTHER_NONPROFIT', cif: ' b08000001 ' })).toBe('COMPANY');
    expect(sellerKindOf({ legalForm: 'SPORTS_ENTITY', cif: 'G08000001' })).toBe('NONPROFIT');
    expect(sellerKindOf({ legalForm: 'PARENTS_ASSOCIATION', cif: 'G08000001' })).toBe('NONPROFIT');
    expect(sellerKindOf({ legalForm: 'FOUNDATION', cif: 'G08000001' })).toBe('NONPROFIT');
    expect(sellerKindOf({ legalForm: 'CULTURAL_ASSOCIATION', cif: 'F08000001' })).toBe('NONPROFIT');
    expect(sellerKindOf({ legalForm: 'PARENTS_ASSOCIATION', cif: null })).toBe('NONPROFIT');
  });
});

describe('Mi Hucha: los 14 días desde el primer pago (decisión 38)', () => {
  const activatedAt = new Date('2026-11-27T10:00:00Z');

  it('14 días naturales sin contar el del alta: el último cuenta entero, en la hora de España; «antes del…» es el día siguiente', () => {
    expect(pledgeWithdrawalLastDay(activatedAt)).toBe('2026-12-11');
    // Medianoche del 12 de diciembre en Madrid (UTC+1).
    expect(pledgeWithdrawalDeadline(activatedAt).toISOString()).toBe('2026-12-11T23:00:00.000Z');
    expect(withinPledgeWithdrawal(activatedAt, new Date('2026-11-27T10:00:00Z'))).toBe(true);
    expect(withinPledgeWithdrawal(activatedAt, new Date('2026-12-11T15:00:00Z'))).toBe(true);
    expect(withinPledgeWithdrawal(activatedAt, new Date('2026-12-11T22:59:59Z'))).toBe(true);
    expect(withinPledgeWithdrawal(activatedAt, new Date('2026-12-11T23:00:00Z'))).toBe(false);
    expect(withinPledgeWithdrawal(activatedAt, new Date('2026-11-26T22:59:59Z'))).toBe(false);
    expect(withinPledgeWithdrawal(null, new Date('2026-11-28T10:00:00Z'))).toBe(false);
    // El cambio de hora no mueve el último día: un alta del 20 de marzo termina el 3 de abril.
    expect(pledgeWithdrawalLastDay(new Date('2027-03-20T12:00:00Z'))).toBe('2027-04-03');
    expect(pledgeWithdrawalDeadline(new Date('2027-03-20T12:00:00Z')).toISOString()).toBe('2027-04-03T22:00:00.000Z');
  });

  it('por email cuenta el día de España en que llegó: del día del primer pago al último de los 14', () => {
    expect(madridDay(activatedAt)).toBe('2026-11-27');
    expect(withinPledgeWithdrawalOnDay(activatedAt, '2026-11-27')).toBe(true);
    expect(withinPledgeWithdrawalOnDay(activatedAt, '2026-12-11')).toBe(true);
    expect(withinPledgeWithdrawalOnDay(activatedAt, '2026-12-12')).toBe(false);
    expect(withinPledgeWithdrawalOnDay(activatedAt, '2026-11-26')).toBe(false);
    expect(withinPledgeWithdrawalOnDay(activatedAt, '27/11/2026')).toBe(false);
    // Un día que no existe no vale (no se compara como texto).
    expect(isIsoDay('2026-02-30')).toBe(false);
    expect(isIsoDay('2026-11-99')).toBe(false);
    expect(isIsoDay('2026-12-01')).toBe(true);
    expect(withinPledgeWithdrawalOnDay(activatedAt, '2026-11-31')).toBe(false);
    expect(withinPledgeWithdrawalOnDay(null, '2026-11-27')).toBe(false);
    // Un primer pago a las 23:30 del 31 de diciembre en Madrid (22:30 UTC) es de ese día, no del siguiente.
    expect(madridDay(new Date('2026-12-31T22:30:00Z'))).toBe('2026-12-31');
  });
});

describe('Una donación con solo la gestión de Mi Hucha devuelta sigue siendo declarable', () => {
  it('sin devolución, o devuelta solo la gestión, sí; devuelto algo más (o lo no gastado de unos vales), no', () => {
    expect(isKeptDonation({ refundedCents: 0 })).toBe(true);
    expect(isKeptDonation({ refundedCents: 25, partialRefund: { reason: 'PLEDGE_FEE_WITHDRAWAL', amountCents: 25 } })).toBe(true);
    expect(isKeptDonation({ refundedCents: 0, partialRefund: { reason: 'PLEDGE_FEE_WITHDRAWAL', amountCents: 25 } })).toBe(true);
    expect(isKeptDonation({ refundedCents: 1_025, partialRefund: { reason: 'PLEDGE_FEE_WITHDRAWAL', amountCents: 25 } })).toBe(false);
    expect(isKeptDonation({ refundedCents: 400, partialRefund: { reason: 'VOUCHER_SALE_CANCELLED', amountCents: 400 } })).toBe(false);
  });
});

describe('Salud de precios con Mi Hucha apagada (R-32)', () => {
  it('apagada, no se avisa de su tarifa; encendida, sí', () => {
    const losing = { ...loadSeedData().globalRules, topupFeeCents: 0, topupFeeBps: 0 };
    expect(evaluatePricingHealth(losing).some((alert) => alert.code === 'HUCHA_FEE_BELOW_GATEWAY_COST')).toBe(true);
    expect(evaluatePricingHealth(losing, {}, { huchaEnabled: true }).some((alert) => alert.code === 'HUCHA_FEE_BELOW_GATEWAY_COST')).toBe(true);
    expect(evaluatePricingHealth(losing, {}, { huchaEnabled: false }).some((alert) => alert.code === 'HUCHA_FEE_BELOW_GATEWAY_COST')).toBe(false);
    // Lo ya cobrado cuenta igual: un margen real negativo sigue avisando.
    expect(evaluatePricingHealth(losing, { huchaTopupFeeCents: -100 }, { huchaEnabled: false }).some((alert) => alert.code === 'SOURCE_NEGATIVE_MARGIN')).toBe(true);
  });
});

const FACTS: ConditionsFacts = {
  kind: 'VOUCHER',
  entityName: 'Basket Vallès',
  holder: 'Club Deportiu Basket Vallès',
  seller: 'NONPROFIT',
  validUntilIso: '2027-01-10T22:59:00.000Z',
  company: { legalName: 'KORUM Plataforma', privacyEmail: 'privacidad@korum.example' },
  documentPath: '/condiciones/entradas-y-vales',
  version: '2026-11-20'
};

describe('La casilla y la ventana «Las condiciones, en resumen» (decisión 48)', () => {
  it('desmarcada; «las condiciones» abre el resumen sin marcarla, con quién vende, los vales y los enlaces; «Cómo usamos tus datos» lo abre por los datos', async () => {
    const onChange = vi.fn();
    renderWithIntl(<PaymentTermsField facts={FACTS} checked={false} onChange={onChange} error={null} />);
    const check = screen.getByRole('checkbox', { name: /He leído y acepto las condiciones de entradas y vales/ });
    expect(check).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'las condiciones de entradas y vales' }));
    expect(onChange).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('conditions-dialog');
    expect(dialog).toHaveAttribute('open');
    const accept = within(dialog).getByTestId('conditions-accept');
    expect(accept).toHaveTextContent('Club Deportiu Basket Vallès es una entidad sin ánimo de lucro, no una empresa.');
    expect(accept).toHaveTextContent('Valen hasta el 10 de enero de 2027');
    expect(within(dialog).getByTestId('conditions-data')).toHaveTextContent('KORUM (KORUM Plataforma)');
    expect(within(dialog).getByTestId('conditions-data')).toHaveTextContent('privacidad@korum.example');
    expect(within(dialog).getByRole('link', { name: /Leer las condiciones completas/ })).toHaveAttribute('href', '/condiciones/entradas-y-vales');
    expect(within(dialog).getByRole('link', { name: /Política de privacidad/ })).toHaveAttribute('href', '/privacidad');
    expect(dialog).toHaveTextContent('2026-11-20');
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Cerrar' })[0]!);
    expect(dialog).not.toHaveAttribute('open');

    await userEvent.click(screen.getByRole('button', { name: 'Cómo usamos tus datos' }));
    expect(dialog).toHaveAttribute('open');
    expect(within(dialog).getByRole('heading', { name: 'Tus datos' })).toHaveFocus();
  });

  it('marcarla avisa a quien la usa; el error va junto a ella y la describe', async () => {
    const onChange = vi.fn();
    const first = renderWithIntl(<PaymentTermsField facts={{ ...FACTS, kind: 'DONATION', seller: null, validUntilIso: null }} checked={false} onChange={onChange} error="Marca la casilla para continuar." />);
    const check = screen.getByRole('checkbox', { name: /He leído y acepto las condiciones/ });
    expect(check).toHaveAttribute('aria-invalid', 'true');
    expect(check).toHaveAccessibleDescription('Marca la casilla para continuar.');
    await userEvent.click(check);
    expect(onChange).toHaveBeenCalledWith(true);
    first.unmount();
    renderWithIntl(<PaymentTermsField facts={{ ...FACTS, kind: 'DONATION', seller: null, validUntilIso: null }} checked onChange={onChange} error={null} />);
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.queryByTestId('payment-terms-error')).toBeNull();
  });

  it('cada pago enseña lo suyo: la donación, todo o nada y la aportación voluntaria; Mi Hucha, los 14 días de la gestión; una entrada de empresa lo dice', async () => {
    const { unmount } = renderWithIntl(<PaymentTermsField facts={{ ...FACTS, kind: 'DONATION', seller: null, validUntilIso: null }} checked={false} onChange={vi.fn()} error={null} />);
    expect(screen.getByTestId('conditions-accept')).toHaveTextContent('Todo o nada');
    expect(screen.getByTestId('conditions-accept')).toHaveTextContent('La aportación voluntaria a KORUM es opcional');
    expect(screen.getByTestId('conditions-accept')).not.toHaveTextContent(/14 días/);
    unmount();
    const pledge = renderWithIntl(<PaymentTermsField facts={{ ...FACTS, kind: 'PLEDGE', seller: null, validUntilIso: null }} checked={false} onChange={vi.fn()} error={null} />, 'ca');
    expect(screen.getByRole('checkbox', { name: /He llegit i accepto les condicions de l’aportació mensual/ })).toBeInTheDocument();
    expect(screen.getByTestId('conditions-accept')).toHaveTextContent('14 dies');
    pledge.unmount();
    renderWithIntl(<PaymentTermsField facts={{ ...FACTS, kind: 'TICKET', seller: 'COMPANY', holder: 'Colegio Sol S.L.', validUntilIso: null }} checked={false} onChange={vi.fn()} error={null} />, 'en');
    expect(screen.getByTestId('conditions-accept')).toHaveTextContent('Colegio Sol S.L. sells as a business.');
    expect(screen.getByTestId('conditions-accept')).toHaveTextContent('If the event is cancelled, you get 100% back.');
  });
});
