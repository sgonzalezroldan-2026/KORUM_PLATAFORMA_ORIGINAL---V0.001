// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import es from '../../messages/es.json';
import { CommunityStep, type RegistrationDraft } from '@/components/auth/registration-steps';

/** Sprint 5.25b (R-15): el primer paso del alta, más corto. La provincia sale del código postal y se enseña; idioma y buscadores se cambian en Ajustes. */

vi.mock('@/i18n/navigation', () => ({ Link: () => null, usePathname: () => '/registro-comunidad', useRouter: () => ({ refresh: () => undefined, replace: () => undefined }) }));

afterEach(cleanup);

const DRAFT: RegistrationDraft = {
  vertical: 'SCHOOL', name: '', slug: '', city: '', postalCode: '', fiscalAddress: '', legalName: '', legalForm: 'PARENTS_ASSOCIATION', centerOwnership: 'PUBLIC', ley49: false,
  contentLocale: 'es', publicIndexing: true, director: { name: '', email: '', phone: '', roleLabel: '', password: '', passwordRepeat: '' }, signatureMode: 'DOUBLE',
  cosigner: { name: '', email: '', roleLabel: '' }, singleSignatureConfirmed: false, representationDeclared: false, referralCode: '', noReminders: false
};

const step = (postalCode: string) =>
  render(
    <NextIntlClientProvider locale="es" messages={es}>
      <CommunityStep draft={{ ...DRAFT, postalCode }} errors={{}} update={() => undefined} appHost="korum.app" />
    </NextIntlClientProvider>
  );

describe('alta más corta (R-15)', () => {
  it('no pregunta la provincia, el idioma ni los buscadores, y dice dónde se cambian los dos últimos', () => {
    step('');
    expect(screen.queryByLabelText('Provincia')).toBeNull();
    expect(screen.queryByLabelText('Idioma en el que escribiréis vuestras campañas')).toBeNull();
    expect(screen.queryByLabelText('Que nuestra página aparezca en buscadores')).toBeNull();
    expect(screen.getByTestId('registration-public-defaults')).toHaveTextContent('en este idioma: Castellano');
    expect(screen.getByTestId('registration-public-defaults')).toHaveTextContent('Ajustes');
  });

  it('enseña la provincia del código postal para que un error se vea', () => {
    step('46001');
    expect(screen.getByText('Provincia: València/Valencia', { exact: false })).toBeInTheDocument();
  });
});
