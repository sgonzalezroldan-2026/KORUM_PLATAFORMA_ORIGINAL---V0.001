import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntityExitSection, type ExitSectionState } from '@/components/panel/entity-exit-section';
import { ApprovalsNoticeProvider } from '@/components/panel/approvals-notice';
import {
  addDays,
  closureEffectiveAt,
  CLOSURE_SHORT_NOTICES,
  exitIsCancellable,
  isBlockedCopyAction,
  isDebtReliefAction,
  isFundReleaseAction,
  isReleaseAction,
  blockedCopySchema,
  parseCorrectionDeadline,
  reasonFitsScope,
  shortNoticeFits,
  suspendSchema,
  suspensionHidesPublic,
  suspensionPolicyOf,
  SUSPENSION_EXCEPTION_ACTIONS,
  SUSPENSION_READ_ACTIONS,
  SUSPENSION_REASONS,
  SUSPENDED_FUNDS_ALERT_DAY,
  SUSPENDED_FUNDS_AUTO_REFUND_DAY
} from '@/core/entity/standing-rules';
import { entitySettingsSchema, settingsToColumns } from '@/core/panel/entity-settings-rules';
import { renderEmail } from '@/services/email/render-email';
import { CONTACT_PHONE_MAX_LENGTH } from '@/core/tax/contact-phone';
import { renderWithIntl } from '../utils/render-with-intl';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  )
}));
const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const actions = { requestEntityExitAction: vi.fn(), cancelEntityExitAction: vi.fn() };
vi.mock('@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/exit-actions', () => ({
  requestEntityExitAction: (...args: unknown[]) => actions.requestEntityExitAction(...args),
  cancelEntityExitAction: (...args: unknown[]) => actions.cancelEntityExitAction(...args)
}));

afterEach(() => {
  vi.clearAllMocks();
});

/**
 * Sprint 5.10d · reglas puras, avisos y sección del panel de la baja y la suspensión (`QA-LEG08`; decisiones 55, 56 y 96 a 99).
 */

describe('qué puede hacer una entidad suspendida (condiciones §15.2, decisión 99)', () => {
  it('consulta todo, conserva las excepciones de la lista cerrada y todo lo demás se bloquea por defecto', () => {
    for (const action of SUSPENSION_READ_ACTIONS) expect(suspensionPolicyOf(action)).toBe('READ');
    for (const action of SUSPENSION_EXCEPTION_ACTIONS) expect(suspensionPolicyOf(action)).toBe('EXCEPTION');
    // Las excepciones de las condiciones: descargar, retirar contenidos, atender derechos, subir documentos, relevar a quien firma y pedir la baja.
    for (const action of ['tax.model182_export', 'dossier.read', 'audit.read', 'organization.image_remove', 'initiative.cover_remove', 'support.ticket_answer', 'kyb.document_upload', 'signer.handover_propose', 'entity.exit_request', 'entity.exit_cancel']) {
      expect(suspensionPolicyOf(action)).not.toBe('BLOCKED');
    }
    // Publicar, cambiar, firmar y mover dinero, y cualquier operación nueva sin clasificar.
    for (const action of ['studio.publish', 'studio.save', 'organization.settings_update', 'organization.image_upload', 'payout.request', 'activity_fund.request', 'sponsor.approve', 'event.cancel', 'expired.refund', 'idea.approve', 'algo.nuevo']) {
      expect(suspensionPolicyOf(action)).toBe('BLOCKED');
    }
    // Lo ya pagado se sigue dando (decisión 102) y rechazar un comercio solo le devuelve su dinero (decisión 101).
    for (const action of ['gate.check_in', 'gate.sync', 'voucher.redeem', 'gate.pin_set', 'gate.code_rotate', 'sponsor.reject']) expect(suspensionPolicyOf(action)).toBe('EXCEPTION');
    // Pagar lo que se debe a KORUM desde el panel y pedir que cada liquidación lo descuente entero (Sprint 5.20c2, decisión 206): también suspendida.
    for (const action of ['entity_debt.pay', 'entity_debt.full_deduction']) expect(suspensionPolicyOf(action)).toBe('EXCEPTION');
    // Apagar o encender los recordatorios es de cada persona (LSSI art. 21, Sprint 5.25d).
    expect(suspensionPolicyOf('panel.reminders')).toBe('EXCEPTION');
    expect(isFundReleaseAction('activity_fund.request')).toBe(true);
    expect(isBlockedCopyAction('audit.read')).toBe(true);
    expect(isBlockedCopyAction('kyb.document_open')).toBe(false);
    // Pedir un enlace de firma lo comprueba su servicio, que sabe sobre qué se firma.
    expect(suspensionPolicyOf('double_check.request')).toBe('SERVICE');
    expect(isReleaseAction('payout.request')).toBe(true);
    expect(isReleaseAction('studio.publish')).toBe(false);
  });

  it('ninguna lectura del código queda sin clasificar (se bloquearía la consulta del panel suspendido)', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name)) files.push(full);
      }
    };
    walk(path.join(process.cwd(), 'src'));
    const READ_LIKE = /\.(list|read|get|view|count|overview|summary|lookup|receipt)$|_(view|open|export|report|list|read|count|get)$/;
    const literals = new Set<string>();
    for (const file of files) {
      const code = readFileSync(file, 'utf8');
      for (const match of code.matchAll(/(?:action: |requireSigner\([^)]*?, |authorize[A-Za-z]*\([^)]*?, |const ACTION = |action: ')'?([a-z0-9_]+\.[a-z0-9_]+)'/g)) literals.add(match[1]!);
    }
    const unclassifiedReads = [...literals].filter((action) => READ_LIKE.test(action) && !action.startsWith('console.') && suspensionPolicyOf(action) === 'BLOCKED');
    expect(unclassifiedReads).toEqual([]);
  });
});

describe('motivos, página pública y avisos más cortos (decisiones 96 y 99)', () => {
  it('la página se oculta solo por fraude, algo ilegal, la ética o lo que exija PAYCOMET o una autoridad, igual que el CHECK de la base', () => {
    const hiding = SUSPENSION_REASONS.filter(suspensionHidesPublic);
    expect(hiding.sort()).toEqual(['ETHICS_FOREIGN_PURPOSE', 'ETHICS_HARMFUL_CONTENT', 'ETHICS_MISLEADING_MONEY', 'FRAUD', 'ILLEGAL_USE', 'PSP_OR_AUTHORITY']);
    const migration = readFileSync(path.join(process.cwd(), 'prisma', 'migrations', '20261205090000_entity_exit_suspension', 'migration.sql'), 'utf8');
    for (const reason of hiding) expect(migration).toContain(`'${reason}'`);
    expect(suspensionHidesPublic('KYB_DOCUMENTS')).toBe(false);
    expect(suspensionHidesPublic('OVERDUE_DEBT')).toBe(false);
    expect(suspensionHidesPublic('SERIOUS_BREACH')).toBe(false);
  });

  it('la deuda vencida es de la entidad: ese motivo solo suspende a toda la entidad; los demás valen también para una campaña (decisión 207)', () => {
    for (const reason of SUSPENSION_REASONS) expect(reasonFitsScope(reason, true)).toBe(true);
    expect(SUSPENSION_REASONS.filter((reason) => !reasonFitsScope(reason, false))).toEqual(['OVERDUE_DEBT']);
    // Con la entidad suspendida solo por una deuda vencida (decisión 207) se pide, se firma y se reintenta; el envío de lo aprobado comprueba la suspensión estricta.
    expect(['payout.request', 'payout.sign_link', 'payout.retry', 'activity_fund.request', 'activity_fund.sign_link', 'activity_fund.retry'].every(isDebtReliefAction)).toBe(true);
    expect(isDebtReliefAction('activity_fund.cancel')).toBe(false);
  });

  it('el aviso de cierre es de 30 días salvo fraude, incumplimientos graves repetidos o una ley o una autoridad, cada uno con su causa', () => {
    const now = new Date('2026-11-27T10:00:00Z');
    expect(closureEffectiveAt(now, null).toISOString()).toBe('2026-12-27T10:00:00.000Z');
    expect(closureEffectiveAt(now, 'FRAUD')).toEqual(now);
    expect(shortNoticeFits('FRAUD', 'FRAUD')).toBe(true);
    expect(shortNoticeFits('KYB_DOCUMENTS', 'FRAUD')).toBe(false);
    expect(shortNoticeFits('SERIOUS_BREACH', 'REPEATED_SERIOUS_BREACH')).toBe(true);
    expect(shortNoticeFits('PSP_OR_AUTHORITY', 'LAW_OR_AUTHORITY')).toBe(true);
    expect(shortNoticeFits('ILLEGAL_USE', 'LAW_OR_AUTHORITY')).toBe(true);
    expect(CLOSURE_SHORT_NOTICES.filter((notice) => shortNoticeFits('OVERDUE_DEBT', notice))).toEqual([]);
  });

  it('el dinero de lo suspendido avisa a 15 días de la ventana de 90 y se devuelve solo antes del día 81', () => {
    expect(SUSPENDED_FUNDS_ALERT_DAY).toBe(75);
    expect(SUSPENDED_FUNDS_AUTO_REFUND_DAY).toBeLessThan(81);
    expect(SUSPENDED_FUNDS_AUTO_REFUND_DAY).toBeGreaterThan(SUSPENDED_FUNDS_ALERT_DAY);
  });

  it('la baja se anula hasta que empiezan los 30 días de descarga (decisión 98)', () => {
    expect(exitIsCancellable('WINDING_DOWN')).toBe(true);
    expect(exitIsCancellable('NOTICE')).toBe(true);
    expect(exitIsCancellable('DOWNLOAD_WINDOW')).toBe(false);
    expect(exitIsCancellable('CLOSED')).toBe(false);
  });

  it('una suspensión exige un motivo de la lista y unos hechos de 10 a 2.000 caracteres; el plazo, entre mañana y un año', () => {
    const base = { organizationId: 'org-1', reason: 'KYB_DOCUMENTS', facts: 'El certificado de la cuenta no coincide.' };
    expect(suspendSchema.safeParse(base).success).toBe(true);
    expect(suspendSchema.safeParse({ ...base, facts: 'corto' }).success).toBe(false);
    expect(suspendSchema.safeParse({ ...base, reason: 'ETHICS' }).success).toBe(false);
    expect(suspendSchema.safeParse({ ...base, initiativeId: '' }).success).toBe(true);
    const now = new Date('2026-11-27T10:00:00Z');
    expect(parseCorrectionDeadline(undefined, now)).toBeNull();
    // El último segundo de ese día en España: en invierno, una hora menos en UTC; en verano, dos (revisiones del 5.10d).
    expect(parseCorrectionDeadline('2026-12-15', now)).toEqual(new Date('2026-12-15T22:59:59.000Z'));
    expect(parseCorrectionDeadline('2027-07-15', now)).toEqual(new Date('2027-07-15T21:59:59.000Z'));
    const shown = new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(parseCorrectionDeadline('2026-12-20', now) as Date);
    expect(shown).toBe('20 de diciembre de 2026');
    expect(parseCorrectionDeadline('no-es-fecha', now)).toBe('INVALID');
    // La referencia de la copia bloqueada no admite nombres con tildes ni símbolos raros: es un número de expediente.
    expect(blockedCopySchema.safeParse({ organizationId: 'o', purpose: 'ENTITY_REQUEST', reference: 'EXP-2027/12' }).success).toBe(true);
    expect(blockedCopySchema.safeParse({ organizationId: 'o', purpose: 'CLAIM', reference: 'Reclamación de María' }).success).toBe(false);
    expect(parseCorrectionDeadline('2026-11-01', now)).toBe('INVALID');
    expect(parseCorrectionDeadline('2028-01-01', now)).toBe('INVALID');
    expect(addDays(now, 1).toISOString()).toBe('2026-11-28T10:00:00.000Z');
  });
});

describe('email general de la entidad', () => {
  const settings = { donationPresetsEuros: [10, 25, 50], defaultDonationIdx: 1, minVotes: 30, maxIdeaDays: 45, sponsorTiersEuros: [100, 250, 500], phone: '', contentLocale: 'es', publicIndexing: true };
  it('se guarda en minúsculas, vacío lo quita y sin el campo no se toca', () => {
    const parsed = entitySettingsSchema.parse({ ...settings, generalEmail: ' Info@AMPA-Sol.es ' });
    expect(settingsToColumns(parsed)).toMatchObject({ generalEmail: 'info@ampa-sol.es' });
    expect(settingsToColumns(entitySettingsSchema.parse({ ...settings, generalEmail: '' }))).toMatchObject({ generalEmail: null });
    expect(settingsToColumns(entitySettingsSchema.parse(settings))).not.toHaveProperty('generalEmail');
    expect(entitySettingsSchema.safeParse({ ...settings, generalEmail: 'no-es-un-email' }).success).toBe(false);
  });
});

describe('avisos por email de la baja y la suspensión (org.standing)', () => {
  const STAGES = ['SUSPENDED', 'LIFTED', 'CLOSURE_ANNOUNCED', 'CLOSURE_CANCELLED', 'EXIT_REQUESTED', 'EXIT_CANCELLED', 'DOWNLOAD_WINDOW', 'CLOSED', 'FUNDS_REFUND', 'FUNDS_RELEASE', 'FUND_RELEASE'] as const;
  const organization = { name: 'AMPA Sol', legalName: 'AMPA CEIP Sol', slug: 'ampa-sol' };

  it('cada fase se compone en los tres idiomas sin huecos sin rellenar, y el cierre no lleva botón', async () => {
    for (const locale of ['es', 'ca', 'en'] as const) {
      for (const stage of STAGES) {
        const email = await renderEmail({
          templateKey: 'org.standing',
          locale,
          payload: { stage, occurredAt: '2026-11-27T10:00:00.000Z', reason: 'FRAUD', facts: 'Hechos comprobados.', initiativeTitle: 'Pizarras', effectiveAt: '2026-12-27T10:00:00.000Z', shortNotice: 'FRAUD', downloadEndsAt: '2027-01-27T10:00:00.000Z', supportEmail: 'soporte@korum.example' },
          createdAt: new Date('2026-11-27T10:00:00Z'),
          appUrl: 'https://korum.example',
          organization
        });
        expect(`${email.subject} ${email.html}`).not.toMatch(/\{[a-zA-Z]+\}/);
        expect(email.subject).toContain('AMPA Sol');
        if (stage === 'CLOSED') expect(email.html).not.toContain('/panel/ampa-sol');
      }
    }
  });

  it('la suspensión dice el motivo, los hechos, el plazo y cómo pedir la revisión', async () => {
    const email = await renderEmail({
      templateKey: 'org.standing',
      locale: 'es',
      payload: { stage: 'SUSPENDED', occurredAt: '2026-11-27T10:00:00.000Z', reason: 'KYB_DOCUMENTS', facts: 'El certificado no coincide.', correctionDeadline: '2026-12-15T23:59:59.000Z', supportEmail: 'soporte@korum.example' },
      createdAt: new Date('2026-11-27T10:00:00Z'),
      appUrl: 'https://korum.example',
      organization
    });
    expect(email.text).toContain('Los documentos de la entidad no son correctos');
    expect(email.text).toContain('El certificado no coincide.');
    expect(email.text).toContain('soporte@korum.example');
    expect(email.text).toContain('no publicar, cambiar, firmar ni mover dinero');
  });
});

describe('sección «Dejar KORUM» del panel', () => {
  const NONE: ExitSectionState = { status: 'NONE', origin: null, cancellable: false, downloadEndsLabel: null };
  const view = (state: ExitSectionState, canAct = true) =>
    renderWithIntl(
      <ApprovalsNoticeProvider>
        <EntityExitSection orgSlug="ampa-sol" state={state} canAct={canAct} email="ana@ampa-sol.es" />
      </ApprovalsNoticeProvider>
    );

  it('pedir la baja enseña lo que pasa y exige marcar que se entiende', async () => {
    actions.requestEntityExitAction.mockResolvedValue({ status: 'OK' });
    view(NONE);
    await userEvent.click(screen.getByTestId('entity-exit-open'));
    expect(screen.getByTestId('entity-exit-effects')).toHaveTextContent('no se publica nada nuevo');
    expect(screen.getByTestId('entity-exit-submit')).toBeDisabled();
    await userEvent.click(screen.getByTestId('entity-exit-confirm'));
    await userEvent.click(screen.getByTestId('entity-exit-submit'));
    expect(actions.requestEntityExitAction).toHaveBeenCalledWith('ampa-sol', { confirm: true });
    expect(refresh).toHaveBeenCalled();
  });

  it('con la entidad suspendida avisa de que pedir la baja no la levanta', async () => {
    view({ ...NONE, suspended: true });
    await userEvent.click(screen.getByTestId('entity-exit-open'));
    expect(screen.getByTestId('entity-exit-suspended')).toHaveTextContent('no levanta la suspensión');
  });

  it('se puede anular antes de los 30 días; después, y en un cierre de KORUM, no', async () => {
    actions.cancelEntityExitAction.mockResolvedValue({ status: 'ERROR', reason: 'TOO_LATE' });
    const { unmount } = view({ status: 'WINDING_DOWN', origin: 'ENTITY', cancellable: true, downloadEndsLabel: null });
    await userEvent.click(screen.getByTestId('entity-exit-open'));
    await userEvent.click(screen.getByTestId('entity-exit-confirm'));
    await userEvent.click(screen.getByTestId('entity-exit-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('ya no se puede anular');
    unmount();
    const late = view({ status: 'DOWNLOAD_WINDOW', origin: 'ENTITY', cancellable: false, downloadEndsLabel: '27 de diciembre de 2026' });
    expect(screen.getByTestId('entity-exit-current')).toHaveTextContent('27 de diciembre de 2026');
    expect(screen.queryByTestId('entity-exit-open')).toBeNull();
    late.unmount();
    view({ status: 'NOTICE', origin: 'KORUM_CLOSURE', cancellable: false, downloadEndsLabel: null });
    expect(screen.getByText(/lo ha decidido KORUM/)).toBeInTheDocument();
  });

  it('el Super-Admin la ve pero no la pide', () => {
    view(NONE, false);
    expect(screen.queryByTestId('entity-exit-open')).toBeNull();
    expect(screen.getByText(/Solo las personas que firman/)).toBeInTheDocument();
  });
});

describe('Modelo 182 de una entidad cerrada, desde la consola (auditoría de seguridad del 5.10d, H1)', () => {
  it('el teléfono se valida con la misma regla que el servidor: 0034 vale; 34 sin el más y signos de más sueltos, no', async () => {
    const { OrgBlockedModel182 } = await import('@/components/admin/org-blocked-model182');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'LEY49_NOT_VERIFIED' }), { status: 422, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const user = userEvent.setup();
      renderWithIntl(<OrgBlockedModel182 orgSlug="entidad-cerrada" years={[2025]} />);
      await user.type(screen.getByLabelText('Persona de contacto de la declaración'), 'Marta Soler');
      const phone = screen.getByLabelText('Teléfono de contacto de la declaración');
      // El navegador corta lo que pasa del tope (user-event no lo hace con type="tel"): cabe el número con prefijo y separadores (H1-bis).
      expect(Number(phone.getAttribute('maxlength'))).toBe(CONTACT_PHONE_MAX_LENGTH);
      expect('0034 612 345 678'.length).toBeLessThanOrEqual(CONTACT_PHONE_MAX_LENGTH);
      for (const rejected of ['34612345678', '612+345+678']) {
        await user.clear(phone);
        await user.type(phone, rejected);
        await user.click(screen.getByRole('button', { name: 'Descargar el Modelo 182' }));
        expect(await screen.findByText('Escribid un teléfono de 9 cifras.')).toBeInTheDocument();
        expect(fetchMock).not.toHaveBeenCalled();
      }
      await user.clear(phone);
      await user.type(phone, '0034 612 345 678');
      await user.click(screen.getByRole('button', { name: 'Descargar el Modelo 182' }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(JSON.parse(String(init.body))).toMatchObject({ contactPhone: '0034 612 345 678', contactName: 'Marta Soler' });
      expect(screen.queryByText('Escribid un teléfono de 9 cifras.')).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
