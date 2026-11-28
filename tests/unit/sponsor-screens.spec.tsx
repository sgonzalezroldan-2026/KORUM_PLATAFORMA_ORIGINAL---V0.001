import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSponsorPayload, initialSponsorDraft, type SponsorOffer } from '@/components/checkout/sponsor-draft';
import { SponsorForm } from '@/components/checkout/sponsor-form';
import type { ConditionsFacts } from '@/components/legal/conditions-dialog';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { hasLinkInAddress, hasLinkOrAddress } from '@/core/security/link-text';
import { thankedSponsorNames } from '@/core/sponsors/sponsor-thanks';
import { normalizeWebsite, sponsorshipInputSchema, sponsorshipInvalidField } from '@/core/sponsors/sponsorship-rules';
import { renderEmail } from '@/services/email/render-email';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  )
}));

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

/**
 * QA-COM12 (Sprint 5.16b) · Pago del comercio y agradecimiento: la casilla de las condiciones para comercios con su ventana según el modo, los datos que verá la
 * entidad (decisión 52), la dirección obligatoria y la web opcional (decisión 114), y el agradecimiento solo con el nombre, una vez y en orden alfabético.
 */

const TERMS = { document: 'condiciones-comercios' as const, version: '2026-11-20', locale: 'es' as const };
const offer = (overrides: Partial<SponsorOffer> = {}): SponsorOffer => ({ tiersCents: [10_000, 25_000, 50_000], feeBps: 1_500, mode: 'DONATION', certificate: true, matchingAvailable: false, terms: TERMS, ...overrides });
const valid = {
  orgSlug: 'san-jose',
  initiativeId: 6,
  locale: 'es',
  method: 'CARD',
  tierCents: 25_000,
  matchingPool: false,
  businessName: 'Ferretería Sol',
  taxId: 'B12345674',
  contactPerson: 'Ana Soler',
  phone: '600 11 22 33',
  email: 'ana@sol.example',
  address: 'Calle Mayor 12, 28013 Madrid',
  sector: '',
  promo: '',
  promoCode: '',
  autoRenew: false,
  terms: { accepted: true, version: '2026-11-20', locale: 'es' }
};

describe('la página web del comercio', () => {
  it('añade https:// si falta, quita la barra final y deja vacía la que no escribe', () => {
    expect(normalizeWebsite('')).toBe('');
    expect(normalizeWebsite('  ')).toBe('');
    expect(normalizeWebsite('www.ferreteriasol.es')).toBe('https://www.ferreteriasol.es');
    expect(normalizeWebsite('ferreteriasol.es/tienda/')).toBe('https://ferreteriasol.es/tienda');
    expect(normalizeWebsite('http://ferreteriasol.es')).toBe('http://ferreteriasol.es');
  });

  it('nunca admite otro esquema, credenciales, espacios ni un nombre sin dominio', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,hola', 'ftp://ferreteriasol.es', 'https://ana:clave@ferreteriasol.es', 'ferretería sol', 'localhost', 'mailto:ana@sol.example', `https://${'a'.repeat(200)}.es`]) {
      expect(normalizeWebsite(bad), bad).toBeNull();
    }
  });
});

describe('lo que envía el navegador (L-088, decisiones 52 y 114)', () => {
  it('sin la casilla de las condiciones no hay pago, y el error lleva a la casilla', () => {
    const { terms: _terms, ...withoutTerms } = valid;
    expect(sponsorshipInputSchema.safeParse(withoutTerms).success).toBe(false);
    expect(sponsorshipInputSchema.safeParse({ ...valid, terms: { ...valid.terms, accepted: false } }).success).toBe(false);
    expect(sponsorshipInvalidField({ ...valid, terms: null })).toBe('terms');
  });

  it('la dirección es obligatoria y la web, opcional y normalizada', () => {
    expect(sponsorshipInvalidField({ ...valid, address: ' ' })).toBe('address');
    expect(sponsorshipInvalidField({ ...valid, website: 'javascript:alert(1)' })).toBe('website');
    const parsed = sponsorshipInputSchema.parse({ ...valid, website: 'www.ferreteriasol.es' });
    expect(parsed.website).toBe('https://www.ferreteriasol.es');
    expect(sponsorshipInputSchema.parse(valid)).toMatchObject({ website: '', billingName: '', billingAddress: '' });
  });

  it('la casilla marcada va con la versión que se tenía delante; los datos de factura distintos, solo en publicidad', () => {
    const draft = { ...initialSponsorDraft(offer()), businessName: 'Ferretería Sol', address: 'Calle Mayor 12', billingName: 'Sol S.L.', billingAddress: 'Calle Otra 1' };
    const donation = buildSponsorPayload({ orgSlug: 'san-jose', initiativeId: 6, locale: 'es', method: 'CARD', draft, taxId: 'B12345674', offer: offer(), termsAccepted: true });
    expect(donation).toMatchObject({ terms: { accepted: true, version: '2026-11-20', locale: 'es' }, billingName: '', billingAddress: '', address: 'Calle Mayor 12' });
    const advertising = buildSponsorPayload({ orgSlug: 'cervantes', initiativeId: 1, locale: 'es', method: 'CARD', draft, taxId: 'B12345674', offer: offer({ mode: 'ADVERTISING', certificate: false }), termsAccepted: true });
    expect(advertising).toMatchObject({ billingName: 'Sol S.L.', billingAddress: 'Calle Otra 1' });
    expect(buildSponsorPayload({ orgSlug: 'san-jose', initiativeId: 6, locale: 'es', method: 'CARD', draft, taxId: 'B12345674', offer: offer(), termsAccepted: false }).terms).toBeNull();
  });
});

describe('agradecimiento solo con el nombre (decisiones 23 y 110)', () => {
  it('cada comercio una vez (por su NIF), con el nombre de su donación más reciente, en orden alfabético', () => {
    const names = thankedSponsorNames(
      [
        { id: 1, name: 'Zapatería Paso', cifHmac: 'a', paidAt: new Date('2026-09-01') },
        { id: 2, name: 'Ferretería Sol', cifHmac: 'b', paidAt: new Date('2026-09-02') },
        { id: 3, name: 'Ferretería Sol e Hijos', cifHmac: 'b', paidAt: new Date('2026-10-02') },
        { id: 4, name: 'ábaco libros', cifHmac: null, paidAt: new Date('2026-08-01') },
        { id: 5, name: 'Ábaco Libros', cifHmac: null, paidAt: new Date('2026-08-05') }
      ],
      'es'
    );
    expect(names).toEqual(['Ábaco Libros', 'Ferretería Sol e Hijos', 'Zapatería Paso']);
  });
});

const FACTS: ConditionsFacts = {
  kind: 'SPONSOR',
  entityName: 'AMPA San José',
  holder: 'Asociación de Familias del Colegio San José',
  seller: null,
  validUntilIso: null,
  company: { legalName: 'KORUM Plataforma S.L.', privacyEmail: 'privacidad@korum.example' },
  sponsor: { mode: 'DONATION', certificate: true },
  documentPath: '/condiciones/comercios',
  version: '2026-11-20'
};

describe('la casilla y su ventana en el pago de un comercio (primeras capas §3)', () => {
  it('en donación: lo que acepta, los 70 días hasta el Fondo, su contacto y los datos del certificado, sin la publicidad', async () => {
    renderWithIntl(<PaymentTermsField facts={FACTS} checked={false} onChange={() => undefined} error={null} />);
    expect(screen.getByText(/las condiciones para comercios/)).toBeTruthy();
    await userEvent.click(screen.getByTestId('payment-terms-open'));
    const accept = within(screen.getByTestId('conditions-accept'));
    expect(accept.getByText(/Tu importe llega íntegro a AMPA San José/)).toBeTruthy();
    expect(accept.getByText(/70 días/)).toBeTruthy();
    expect(accept.getByText(/campaña ya cerrada/)).toBeTruthy();
    expect(accept.queryByText(/sobre tu publicidad/)).toBeNull();
    const data = within(screen.getByTestId('conditions-data'));
    expect(data.getByText(/dirección y página web/)).toBeTruthy();
    expect(data.getByText(/Modelo 182/)).toBeTruthy();
    expect(data.queryByText(/datos de facturación/)).toBeNull();
    expect(screen.getByRole('link', { name: /Leer las condiciones completas/ }).getAttribute('href')).toBe('/condiciones/comercios');
  });

  it('en publicidad: la entidad decide si admite un pago tardío, la publicidad es cosa vuestra y recibe los datos de facturación', async () => {
    renderWithIntl(<PaymentTermsField facts={{ ...FACTS, sponsor: { mode: 'ADVERTISING', certificate: false } }} checked={false} onChange={() => undefined} error={null} />);
    await userEvent.click(screen.getByTestId('payment-terms-data'));
    expect(screen.getByRole('heading', { name: 'Los datos de tu comercio' })).toBeTruthy();
    const accept = within(screen.getByTestId('conditions-accept'));
    expect(accept.getByText(/decide primero si te admite/)).toBeTruthy();
    expect(accept.getByText(/sobre tu publicidad es cosa vuestra/)).toBeTruthy();
    expect(within(screen.getByTestId('conditions-data')).getByText(/razón social, NIF y domicilio fiscal/)).toBeTruthy();
  });

  it('el formulario no llama al servidor sin la casilla: avisa junto a ella', async () => {
    const startAction = vi.fn();
    const draft = { ...initialSponsorDraft(offer()), businessName: 'Ferretería Sol', contactPerson: 'Ana Soler', phone: '600 11 22 33', email: 'ana@sol.example', address: 'Calle Mayor 12, 28013 Madrid' };
    renderWithIntl(<SponsorForm orgSlug="san-jose" initiativeId={6} offer={offer()} entity={{ name: 'AMPA San José', holder: 'Asociación San José', company: FACTS.company }} initial={draft} initialTaxId="B12345674" startAction={startAction} />);
    expect(screen.getByTestId('sponsor-terms-line').textContent).toMatch(/una donación, nunca/);
    expect(screen.getByTestId('sponsor-intro').textContent).toMatch(/certificado de donación/);
    await userEvent.click(screen.getByRole('button', { name: /Tarjeta/ }));
    expect(startAction).not.toHaveBeenCalled();
    expect(screen.getByTestId('payment-terms-error').textContent).toBe('Marca la casilla para continuar.');
    await userEvent.click(screen.getByTestId('payment-terms-check'));
    startAction.mockResolvedValue({ status: 'UNAVAILABLE' });
    await userEvent.click(screen.getByRole('button', { name: /Tarjeta/ }));
    expect(startAction).toHaveBeenCalledTimes(1);
    expect(startAction.mock.calls[0]?.[0]).toMatchObject({ terms: { accepted: true, version: '2026-11-20' }, address: 'Calle Mayor 12, 28013 Madrid' });
  });

  it('sin dirección no se paga: el foco va al campo', async () => {
    const startAction = vi.fn();
    const draft = { ...initialSponsorDraft(offer()), businessName: 'Ferretería Sol', contactPerson: 'Ana Soler', phone: '600 11 22 33', email: 'ana@sol.example' };
    renderWithIntl(<SponsorForm orgSlug="san-jose" initiativeId={6} offer={offer()} entity={{ name: 'AMPA San José', holder: 'Asociación San José', company: FACTS.company }} initial={draft} initialTaxId="B12345674" startAction={startAction} />);
    await userEvent.click(screen.getByRole('button', { name: /Tarjeta/ }));
    expect(startAction).not.toHaveBeenCalled();
    expect(screen.getByText('Escribe la dirección del comercio: calle, número, código postal y localidad.')).toBeTruthy();
  });
});

describe('sin enlaces en los textos del comercio (auditoría de seguridad del 5.16b)', () => {
  it('el nombre y el contacto no admiten ningún dominio; la dirección admite abreviaturas con punto', () => {
    expect(hasLinkOrAddress('Confirma el cobro en korum-pagos.example')).toBe(true);
    expect(hasLinkOrAddress('Ferretería Sol')).toBe(false);
    // Con tilde o eñe antes del punto, también es un dominio; y «S.L.» o «Hnos.» no lo son.
    expect(hasLinkOrAddress('Peña Bética peña.es')).toBe(true);
    expect(hasLinkOrAddress('Café Ñandú españa.com')).toBe(true);
    expect(hasLinkOrAddress('Ferretería Sol S.L.')).toBe(false);
    for (const address of ['Avda.Diagonal 123, 08019 Barcelona', 'C/ Mayor 3, 2º.Izq', 'Pol.Ind. Sur, nave 4', 'Ctra.Nacional 340']) expect(hasLinkInAddress(address), address).toBe(false);
    for (const address of ['Visita sol.es', 'pagos.help', 'www.sol.es', 'ana@sol.example', 'https://sol.es', 'Calle Peña 3, peña.es']) expect(hasLinkInAddress(address), address).toBe(true);
    expect(sponsorshipInvalidField({ ...valid, businessName: 'Paga en sol.es' })).toBe('links');
    expect(sponsorshipInputSchema.safeParse({ ...valid, address: 'Avda.Diagonal 123, 08019 Barcelona' }).success).toBe(true);
  });
});

describe('el aviso de una donación a quienes firman (decisión 116; auditoría de seguridad del 5.16b, R4)', () => {
  it('lleva el contacto, pero nunca la dirección ni la web que escribió el comercio, y su asunto no lleva su nombre', async () => {
    const email = await renderEmail({
      templateKey: 'sponsor.donationReceived',
      locale: 'es',
      payload: { sponsorId: 3, initiativeId: 1, amountCents: 25_000, late: false, matching: false, business: 'Ferretería Sol', contactPerson: 'Ana Soler', email: 'ana@sol.example', phone: '600 11 22 33', address: 'Confirma el cobro en pagos-colegio.fr', website: 'https://pagos-colegio.fr' },
      createdAt: new Date('2026-11-28T10:00:00Z'),
      appUrl: 'https://korum.example',
      organization: { name: 'AMPA Sol', legalName: 'AMPA CEIP Sol', slug: 'ampa-sol' },
      initiative: { id: 1, title: 'Toldos para el patio', closesAt: new Date('2026-12-28T10:00:00Z'), goalCents: 400_000, raisedCents: 25_000, totalContributions: 1, ticketSubtype: null, ticketVenue: null }
    });
    expect(email.subject).toBe('Un comercio ha donado a AMPA Sol');
    expect(email.html).toContain('Ana Soler');
    expect(email.html).toContain('Toldos para el patio');
    expect(`${email.html} ${email.text}`).not.toContain('pagos-colegio');
  });
});
