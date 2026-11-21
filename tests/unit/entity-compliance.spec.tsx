import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { KybHolderChoice, appendHolder, EMPTY_HOLDER, holderReady, type KybHolderDraft } from '@/components/panel/kyb-holder-choice';
import { SignatureRevalidate } from '@/components/panel/idea-signature-revalidate';
import { accessReviewDue, ACCESS_REVIEW_INTERVAL_DAYS, CONSOLE_CONFIDENTIALITY_VERSION, hasAcceptedConfidentiality, nextAccessReviewAt } from '@/core/admin/console-confidentiality';
import { revalidateSignatureSchema } from '@/core/ideas/idea-moderation-rules';
import { kybHolderSchema, kybNeedsHolder } from '@/core/panel/entity-settings-rules';
import { canOpenKybDocument } from '@/core/panel/kyb-access';
import { handoverCode } from '@/core/panel/team-rules';
import type { SessionActor } from '@/repositories/tenant-guard';
import { renderWithIntl } from '../utils/render-with-intl';

// La navegación de next-intl no existe en jsdom: el enlace a la política se pinta como un enlace normal.
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  )
}));

/**
 * Sprint 5.10c · reglas puras y componentes de la entidad, el buzón de ideas y la consola (`QA-LEG05`): de quién es el documento de identidad y quién lo abre
 * (decisión 92), el motivo al dar por buena una firma (decisión 93), el compromiso y la revisión de la consola (decisión 94) y el código de un relevo (`L-049`).
 */

const signer = (userId: string): SessionActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId: 'org-1', role: 'DIRECTOR' }], secondFactor: true });
const korum: SessionActor = { kind: 'user', userId: 'admin', isSuperadmin: true, memberships: [], secondFactor: true };

describe('documento de identidad de quien representa (decisión 92, L-042)', () => {
  it('solo lo abren quien lo subió y el Super-Admin; los demás documentos, cualquier firmante', () => {
    const dni = { kind: 'REPRESENTATIVE_ID', uploadedById: 'ana' };
    expect(canOpenKybDocument(signer('ana'), dni)).toBe(true);
    expect(canOpenKybDocument(signer('luis'), dni)).toBe(false);
    expect(canOpenKybDocument(korum, dni)).toBe(true);
    expect(canOpenKybDocument({ kind: 'anonymous' }, dni)).toBe(false);
    // Uno sin autor guardado solo lo abre KORUM.
    expect(canOpenKybDocument(signer('ana'), { kind: 'REPRESENTATIVE_ID', uploadedById: null })).toBe(false);
    expect(canOpenKybDocument(signer('luis'), { kind: 'STATUTES', uploadedById: 'ana' })).toBe(true);
  });

  it('al subirlo se dice de quién es: de quien lo sube, de la otra persona firmante o de alguien avisado', () => {
    expect(kybNeedsHolder('REPRESENTATIVE_ID')).toBe(true);
    expect(kybNeedsHolder('TAX_ID_CARD')).toBe(false);
    expect(kybHolderSchema.safeParse({ holder: 'SELF' }).success).toBe(true);
    expect(kybHolderSchema.safeParse({ holder: 'OTHER_SIGNER', holderUserId: 'luis' }).success).toBe(true);
    expect(kybHolderSchema.safeParse({ holder: 'OTHER_SIGNER' }).success).toBe(false);
    expect(kybHolderSchema.safeParse({ holder: 'THIRD_PARTY', thirdPartyInformed: true }).success).toBe(true);
    expect(kybHolderSchema.safeParse({ holder: 'THIRD_PARTY' }).success).toBe(false);
    expect(kybHolderSchema.safeParse({ holder: 'SELF', holderUserId: 'luis' }).success).toBe(false);
  });

  it('el formulario pide elegir, avisa del email a la otra persona y exige la casilla si es de un tercero', async () => {
    const seen: KybHolderDraft[] = [];
    function Form() {
      const [value, setValue] = useState<KybHolderDraft>(EMPTY_HOLDER);
      return (
        <KybHolderChoice
          value={value}
          onChange={(next) => {
            seen.push(next);
            setValue(next);
          }}
          otherSigners={[{ userId: 'luis', name: 'Luis Gómez', roleLabel: 'Presidencia del AFA' }]}
          error={null}
        />
      );
    }
    renderWithIntl(<Form />);
    expect(screen.getByRole('group', { name: '¿De quién es este documento?' })).toBeInTheDocument();
    expect(screen.getByText(/Solo podrán abrirlo quien lo sube y el equipo de KORUM/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Es de Luis Gómez (Presidencia del AFA)' }));
    expect(seen.at(-1)).toEqual({ holder: 'OTHER_SIGNER', holderUserId: 'luis', thirdPartyInformed: false });
    expect(screen.getByText(/Le avisaremos por email/)).toBeInTheDocument();
    expect(holderReady(seen.at(-1)!)).toBe(true);
    await userEvent.click(screen.getByRole('radio', { name: 'Es de otra persona que no firma en KORUM' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /He avisado a esa persona/ }));
    expect(seen.at(-1)).toEqual({ holder: 'THIRD_PARTY', holderUserId: null, thirdPartyInformed: true });
    expect(screen.getByRole('link', { name: /Política de privacidad/ })).toHaveAttribute('href', '/privacidad');
    const third: KybHolderDraft = { holder: 'THIRD_PARTY', holderUserId: null, thirdPartyInformed: false };
    expect(holderReady(third)).toBe(false);
    expect(holderReady({ ...third, thirdPartyInformed: true })).toBe(true);
    const data = new FormData();
    appendHolder(data, { ...third, thirdPartyInformed: true });
    expect([...data.entries()]).toEqual([
      ['holder', 'THIRD_PARTY'],
      ['thirdPartyInformed', 'true']
    ]);
  });
});

describe('firmas del buzón dadas por buenas (decisión 93, L-007)', () => {
  it('el motivo es obligatorio y de una lista cerrada, sin texto libre', () => {
    expect(revalidateSignatureSchema.safeParse({ ideaId: 1, signatureId: 2, reason: 'SHARED_FAMILY_DEVICE' }).success).toBe(true);
    expect(revalidateSignatureSchema.safeParse({ ideaId: 1, signatureId: 2 }).success).toBe(false);
    expect(revalidateSignatureSchema.safeParse({ ideaId: 1, signatureId: 2, reason: 'Es la abuela de Marta' }).success).toBe(false);
  });

  it('«Dar por buena» abre los motivos; sin elegir uno no se confirma, y Escape lo cierra devolviendo el foco', async () => {
    const onConfirm = vi.fn();
    renderWithIntl(<SignatureRevalidate signatureId={7} pending={false} onConfirm={onConfirm} />);
    await userEvent.click(screen.getByRole('button', { name: 'Dar por buena' }));
    const group = screen.getByRole('group', { name: '¿Por qué la dais por buena?' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar el motivo' })).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: /Firmaron desde la red del centro/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirmar el motivo' }));
    expect(onConfirm).toHaveBeenCalledWith('SHARED_NETWORK');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dar por buena' })).toBeInTheDocument();
  });
});

describe('consola: compromiso de confidencialidad y revisión semestral (decisión 94, L-059)', () => {
  it('solo vale la versión vigente del compromiso', () => {
    expect(hasAcceptedConfidentiality({ consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION })).toBe(true);
    expect(hasAcceptedConfidentiality({ consoleConfidentialityVersion: '2020-01-01' })).toBe(false);
    expect(hasAcceptedConfidentiality({ consoleConfidentialityVersion: null })).toBe(false);
  });

  it('la revisión toca si nunca se hizo o hace 6 meses de la última', () => {
    const last = new Date('2026-05-01T10:00:00Z');
    expect(ACCESS_REVIEW_INTERVAL_DAYS).toBe(182);
    expect(nextAccessReviewAt(last)?.toISOString()).toBe('2026-10-30T10:00:00.000Z');
    expect(accessReviewDue(null, new Date('2026-11-21T00:00:00Z'))).toBe(true);
    expect(accessReviewDue(last, new Date('2026-10-30T09:59:59Z'))).toBe(false);
    expect(accessReviewDue(last, new Date('2026-10-30T10:00:00Z'))).toBe(true);
  });
});

describe('código del relevo (L-049)', () => {
  it('sale del identificador: REL- y sus 8 últimos caracteres en mayúsculas', () => {
    expect(handoverCode('cmhx1abcd2345efgh')).toBe('REL-2345EFGH');
    expect(handoverCode('cmhx1abcd2345efgh')).toMatch(/^REL-[A-Z0-9]{8}$/);
  });
});
