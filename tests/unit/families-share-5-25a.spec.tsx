import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ResultShare } from '@/components/checkout/result-share';
import { FiscalFields, type FiscalDraft } from '@/components/checkout/fiscal-fields';
import { finalHoursHorizon, finalHoursNoticeDue, inFinalHoursRange, inFinalHoursWindow } from '@/core/public/final-hours';
import { buildShareUrl, whatsappShareUrl } from '@/core/public/whatsapp';
import { renderEmail, type RenderEmailInput } from '@/services/email/render-email';
import { TEMPLATE_CATALOG } from '@/services/email/templates/catalog';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/config/env', () => ({ getEnv: () => ({ PAYCOMET_MODE: 'mock' }) }));

/**
 * Sprint 5.25a · Familias: que más aporten y lo compartan (P12). El aviso de las últimas 72 horas a quien ya aportó (R-07, decisión 82), el recibo con el avance
 * y el botón de WhatsApp (R-04, R-10), «¿Algún problema con este pago?» (R-08), el agradecimiento de la entidad en el email de las fotos (R-06), el WhatsApp
 * tras pagar con el reto del curso en positivo (R-05) y el NIF detrás de un enlace (R-02).
 */

const HOUR = 3_600_000;
const NOW = new Date('2026-12-10T10:00:00.000Z');
const campaign = (overrides: Partial<Parameters<typeof finalHoursNoticeDue>[0]> = {}) => ({
  status: 'FUNDRAISING',
  format: 'BUDGET',
  ticketSubtype: null,
  goalCents: 120_000,
  raisedCents: 90_000,
  closesAt: new Date(NOW.getTime() + 48 * HOUR),
  ...overrides
});

describe('aviso de las últimas 72 horas: cuándo toca (decisión 82)', () => {
  it('entre el 50 % y el 99 % de la meta, contado en céntimos y nunca con el porcentaje redondeado', () => {
    expect(inFinalHoursRange(60_000, 120_000)).toBe(true);
    expect(inFinalHoursRange(59_999, 120_000)).toBe(false);
    expect(inFinalHoursRange(119_999, 120_000)).toBe(true);
    expect(inFinalHoursRange(120_000, 120_000)).toBe(false);
    expect(inFinalHoursRange(0, 0)).toBe(false);
  });

  it('en las últimas 72 horas y con los pagos aún abiertos (se cierran 20 minutos antes)', () => {
    const closesAt = new Date(NOW.getTime() + 72 * HOUR);
    expect(inFinalHoursWindow(closesAt, NOW)).toBe(true);
    expect(inFinalHoursWindow(new Date(closesAt.getTime() + 1), NOW)).toBe(false);
    expect(inFinalHoursWindow(new Date(NOW.getTime() + 25 * 60_000), NOW)).toBe(true);
    expect(inFinalHoursWindow(new Date(NOW.getTime() + 15 * 60_000), NOW)).toBe(false);
    expect(finalHoursHorizon(NOW).getTime()).toBe(NOW.getTime() + 72 * HOUR);
  });

  it('solo en campañas con presupuesto que siguen recaudando: nunca en entradas, vales ni campañas conseguidas o cerradas', () => {
    expect(finalHoursNoticeDue(campaign(), NOW)).toBe(true);
    expect(finalHoursNoticeDue(campaign({ format: 'TICKETING', ticketSubtype: 'EVENT' }), NOW)).toBe(false);
    expect(finalHoursNoticeDue(campaign({ format: 'TICKETING', ticketSubtype: 'VOUCHER' }), NOW)).toBe(false);
    expect(finalHoursNoticeDue(campaign({ status: 'GOAL_REACHED' }), NOW)).toBe(false);
    expect(finalHoursNoticeDue(campaign({ raisedCents: 30_000 }), NOW)).toBe(false);
    expect(finalHoursNoticeDue(campaign({ closesAt: new Date(NOW.getTime() + 5 * 24 * HOUR) }), NOW)).toBe(false);
  });
});

const ORGANIZATION = { name: 'AMPA Colegio Sol', legalName: 'AMPA del Colegio Sol', slug: 'colegio-sol' };
const INITIATIVE = {
  id: 7,
  title: 'Pizarras para ESO',
  closesAt: new Date(NOW.getTime() + 48 * HOUR),
  goalCents: 120_000,
  raisedCents: 90_000,
  totalContributions: 40,
  ticketSubtype: null,
  ticketVenue: null,
  voucherValidUntil: null,
  status: 'FUNDRAISING',
  format: 'BUDGET'
};
const RECEIPT = { initiativeId: 7, amountCents: 2_500, guaranteeCents: 0, totalCents: 2_500, reference: 'KD-000123', groupName: null, fiscalCertificate: true };
const render = (templateKey: string, payload: unknown, overrides: Partial<RenderEmailInput> = {}) =>
  renderEmail({ templateKey, locale: 'es', payload, createdAt: NOW, appUrl: 'https://korum.test', organization: ORGANIZATION, initiative: INITIATIVE, ...overrides });
const buttonOf = (html: string) => /href="([^"]*)" style="display:inline-block/.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? '';

describe('recibo de una donación (R-04, R-08, R-10)', () => {
  it('mientras la campaña recauda: el avance, el botón «Compartir por WhatsApp», «Mi cuenta» y «¿Algún problema con este pago?»', async () => {
    const email = await render('contribution.receipt', RECEIPT);
    expect(email.text).toContain('Ya va el 75 %: faltan 300,00 € y quedan 2 días.');
    expect(email.text).toContain('Con este mismo email entras cuando quieras en «Mi cuenta» para ver tus recibos');
    expect(buttonOf(email.html)).toMatch(/^https:\/\/wa\.me\/\?text=/);
    expect(decodeURIComponent(buttonOf(email.html))).toContain('https://korum.test/colegio-sol/iniciativas/7');
    expect(email.text).toContain('Ver la iniciativa');
    expect(email.text).toContain('https://korum.test/mi-cuenta');
    // La ayuda con el tema y la referencia ya escritos: no abre sesión ni da acceso a nada.
    expect(email.text).toContain('¿Algún problema con este pago?');
    expect(email.text).toContain('https://korum.test/colegio-sol/ayuda?tema=pago&referencia=KD-000123#support-title');
  });

  it('con la meta conseguida, o ya sin poder aportar, el botón vuelve a ser «Ver la iniciativa» y no cuenta lo que falta', async () => {
    for (const initiative of [{ ...INITIATIVE, raisedCents: 120_000, status: 'GOAL_REACHED' }, { ...INITIATIVE, closesAt: new Date(NOW.getTime() + 10 * 60_000) }]) {
      const email = await render('contribution.receipt', RECEIPT, { initiative });
      expect(buttonOf(email.html)).toBe('https://korum.test/colegio-sol/iniciativas/7');
      expect(email.text).not.toContain('Ya va el');
      expect(email.text).toContain('¿Algún problema con este pago?');
    }
  });

  it('el avance se mide al enviarlo, no al escribirlo, y una campaña suspendida no pide compartir', async () => {
    // Escrito cuando aún se podía aportar y enviado ya con los pagos cerrados: no invita a compartir.
    const late = await render('contribution.receipt', RECEIPT, { sentAt: new Date(INITIATIVE.closesAt.getTime() - 10 * 60_000) });
    expect(buttonOf(late.html)).toBe('https://korum.test/colegio-sol/iniciativas/7');
    const suspended = await render('contribution.receipt', RECEIPT, { initiative: { ...INITIATIVE, suspended: true } });
    expect(buttonOf(suspended.html)).toBe('https://korum.test/colegio-sol/iniciativas/7');
    expect(suspended.text).not.toContain('Ya va el');
  });
});

describe('email de las últimas 72 horas (R-07, decisión 82)', () => {
  const payload = { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' };

  it('dice lo que falta y hasta cuándo, la garantía de devolución y que solo se escribe esta vez; el botón comparte por WhatsApp', async () => {
    const email = await render('initiative.finalHoursSupporter', payload);
    expect(email.subject).toBe('Últimos días para «Pizarras para ESO»: ya va el 75 %');
    expect(email.text).toContain('faltan 300,00 € para la meta');
    expect(email.text).toContain('Si no se llega a la meta, te devolvemos el 100 % de lo que pagaste, sin que tengas que pedirlo.');
    expect(email.text).toContain('Te escribimos solo esta vez porque aportaste a esta iniciativa.');
    expect(buttonOf(email.html)).toMatch(/^https:\/\/wa\.me\/\?text=/);
    expect(email.text).not.toMatch(/2\.500|25,00/);
    for (const locale of ['ca', 'en'] as const) {
      const other = await render('initiative.finalHoursSupporter', payload, { locale });
      expect(other.text).toMatch(/100 %|100%/);
    }
  });

  it('al enviarlo se vuelve a comprobar: si ya llegó a la meta, bajó del 50 % o dejó de recaudar, no sale', () => {
    const relevant = TEMPLATE_CATALOG.get('initiative.finalHoursSupporter')!.stillRelevant;
    const context = { organization: ORGANIZATION };
    expect(relevant({ ...context, initiative: INITIATIVE }, NOW)).toBe(true);
    expect(relevant({ ...context, initiative: { ...INITIATIVE, raisedCents: 120_000 } }, NOW)).toBe(false);
    expect(relevant({ ...context, initiative: { ...INITIATIVE, raisedCents: 40_000 } }, NOW)).toBe(false);
    expect(relevant({ ...context, initiative: { ...INITIATIVE, status: 'REFUNDING' } }, NOW)).toBe(false);
    expect(relevant({ ...context, initiative: undefined }, NOW)).toBe(false);
    // Suspendida la campaña o la entidad, no se pide a nadie que la comparta.
    expect(relevant({ ...context, initiative: { ...INITIATIVE, suspended: true } }, NOW)).toBe(false);
    // Las demás plantillas siempre se envían.
    expect(TEMPLATE_CATALOG.get('contribution.receipt')!.stillRelevant({ ...context, initiative: undefined }, NOW)).toBe(true);
  });
});

describe('email de las fotos con el agradecimiento de la entidad (R-06)', () => {
  it('lleva el mensaje que escribió la entidad; sin él, el agradecimiento de siempre', async () => {
    const reached = { ...INITIATIVE, status: 'CLOSED', raisedCents: 120_000 };
    const payload = { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' };
    const withThanks = await render('initiative.achievementPhotos', payload, { initiative: { ...reached, thanksMessage: '¡Gracias, familias! Ya estrenamos las pizarras.' } });
    expect(withThanks.text).toContain('AMPA Colegio Sol os dice: «¡Gracias, familias! Ya estrenamos las pizarras.»');
    // Un agradecimiento normal, con sus puntos y cifras, sí sale.
    const normal = await render('initiative.achievementPhotos', payload, { initiative: { ...reached, thanksMessage: 'Gracias a las 120 familias. Ya estrenamos 3 pizarras, ¡nos vemos en clase!' } });
    expect(normal.text).toContain('os dice');
    const plain = await render('initiative.achievementPhotos', payload, { initiative: { ...reached, thanksMessage: null } });
    expect(plain.text).not.toContain('os dice');
    // Con un enlace o un dato de contacto, la frase de siempre: el email de KORUM no lleva a quien donó a otra parte.
    for (const thanksMessage of ['Escribidnos a ampa@colegio-sol.es', 'Más fotos en www.fotos-sol.com', 'Llamad al 612 345 678', 'Visitad ampa-sol.co', 'Pagad en donar-ampa.shop', 'Info en AMPA.IO', 'Fotos en ampa-sol.app/fotos', 'Más en ampa.рф']) {
      const withContact = await render('initiative.achievementPhotos', payload, { initiative: { ...reached, thanksMessage } });
      expect(withContact.text).not.toContain('os dice');
    }
  });
});

describe('compartir por WhatsApp tras pagar (R-05)', () => {
  const base = { initiativeId: 7, title: 'Pizarras para ESO', entityName: 'AMPA Colegio Sol', url: 'https://korum.test/colegio-sol/iniciativas/7', groups: [], kind: 'DONATION' as const, pct: 75 };

  it('celebra el reto del curso en positivo, sin nombres ni comparaciones, y el enlace lleva el curso para su tarjeta', () => {
    renderWithIntl(<ResultShare {...base} course={{ name: '3º de Primaria', slug: '3-de-primaria', families: 28, target: 30, reward: 'una tarde de cine' }} />);
    const preview = screen.getByTestId('result-whatsapp-preview');
    expect(preview).toHaveTextContent('Al reto de 3º de Primaria solo le faltan 2 aportaciones para conseguir «una tarde de cine». ¿Te sumas?');
    const href = screen.getByTestId('result-whatsapp').getAttribute('href')!;
    expect(href).toBe(whatsappShareUrl(preview.textContent!.replace('Mensaje que se enviará: ', ''), buildShareUrl(base.url, '3-de-primaria')));
    expect(screen.getByRole('button', { name: /Otras formas de compartir/ })).toBeInTheDocument();
  });

  it('con el reto ya conseguido lo celebra; sin curso, cuenta el avance de la campaña', () => {
    const { unmount } = renderWithIntl(<ResultShare {...base} course={{ name: '3º de Primaria', slug: '3-de-primaria', families: 31, target: 30, reward: null }} />);
    expect(screen.getByTestId('result-whatsapp-preview')).toHaveTextContent('¡El reto de 3º de Primaria ya está conseguido!');
    unmount();
    renderWithIntl(<ResultShare {...base} course={null} />);
    expect(screen.getByTestId('result-whatsapp-preview').textContent).toContain('Ya va el 75 %. ¿Te sumas?');
  });

  it('un reto con objetivo 0 cuenta como una aportación, como la pegatina de la página', () => {
    const { unmount } = renderWithIntl(<ResultShare {...base} course={{ name: '3º de Primaria', slug: '3-de-primaria', families: 0, target: 0, reward: null }} />);
    expect(screen.getByTestId('result-whatsapp-preview')).toHaveTextContent('Para el reto de 3º de Primaria solo falta 1 aportación');
    unmount();
    renderWithIntl(<ResultShare {...base} course={{ name: '3º de Primaria', slug: '3-de-primaria', families: 1, target: 0, reward: null }} />);
    expect(screen.getByTestId('result-whatsapp-preview')).toHaveTextContent('¡El reto de 3º de Primaria ya está conseguido!');
  });
});

describe('el NIF, detrás de un enlace en el pago de una donación (R-02)', () => {
  function Harness() {
    const [draft, setDraft] = useState<FiscalDraft>({ wantsCertificate: false, fullName: '', provinceCode: '' });
    const [taxId, setTaxId] = useState('');
    return (
      <FiscalFields
        offer={{ certificate: true, provinces: [{ code: '28', name: 'Madrid' }], legalName: 'AMPA del Colegio Sol' }}
        draft={draft}
        update={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        taxId={taxId}
        onTaxIdChange={setTaxId}
        error={null}
        askAgain={false}
        collapsed
      />
    );
  }

  it('empieza como un enlace; al pulsarlo, se marca el certificado y el foco va al NIF', () => {
    renderWithIntl(<Harness />);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByTestId('fiscal-reveal'));
    expect(screen.getByRole('checkbox', { name: /Quiero mi certificado fiscal/ })).toBeChecked();
    expect(document.activeElement).toBe(screen.getAllByRole('textbox')[0]);
    // Desmarcada, la casilla se queda (no vuelve a ser el enlace) y volver a marcarla no mueve el foco.
    const box = screen.getByRole('checkbox', { name: /Quiero mi certificado fiscal/ });
    fireEvent.click(box);
    expect(screen.queryByTestId('fiscal-reveal')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    box.focus();
    fireEvent.click(box);
    expect(document.activeElement).toBe(box);
  });
});
