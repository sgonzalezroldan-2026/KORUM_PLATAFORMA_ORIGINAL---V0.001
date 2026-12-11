import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ChargebackDecision } from '@/components/admin/chargeback-decision';
import { ToastProvider } from '@/components/ui/toast-provider';
import {
  allowedOutcomes,
  chargebackDecisionSchema,
  chargebackFeeLines,
  chargebackReference,
  claimableCentsOf,
  explanationProblem,
  resolutionLines,
  toReviewLines
} from '@/core/finance/chargeback-review-rules';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { validateJournal } from '@/core/finance/ledger-validation';
import type { Db } from '@/lib/db';
import { deliveredByCase } from '@/services/admin/chargeback-delivery';
import { renderWithIntl } from '../utils/render-with-intl';

/**
 * Sprint 5.19b · Contracargo de algo ya liquidado: revisión y decisión (decisión 53, QA-PAY17). Reglas puras (qué pasa a revisión, qué se puede reclamar, los
 * asientos de cada cierre) y el formulario de cierre de la consola.
 */

const resolveAction = vi.fn();
vi.mock('@/app/[locale]/(superadmin)/admin/contracargos/actions', () => ({ resolveChargebackCaseAction: (payload: unknown) => resolveAction(payload) }));
const refresh = vi.fn();
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children }: { href: unknown; children: ReactNode }) => <a href={typeof href === 'string' ? href : '/acceso/doble-factor'}>{children}</a>,
  useRouter: () => ({ refresh })
}));

const ORG = 'org-1';
const sum = (lines: JournalLine[], direction: 'DEBIT' | 'CREDIT') => lines.filter((line) => line.direction === direction).reduce((total, line) => total + line.amountCents, 0);

describe('QA-PAY17 · reglas del contracargo en revisión', () => {
  it('lo que el asiento cargaba como pérdida pasa entero a revisión, en un solo cargo con la entidad; el resto no cambia', () => {
    const lines: JournalLine[] = [
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 2_500, organizationId: ORG },
      { account: 'MATCHING_POOL', direction: 'DEBIT', amountCents: 500, organizationId: ORG, initiativeId: 3, sponsorId: 9 },
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 300, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 3_300, organizationId: ORG }
    ];
    const review = toReviewLines(lines, ORG);
    expect(review.inReviewCents).toBe(2_800);
    expect(review.lines.some((line) => line.account === 'CHARGEBACK_LOSSES')).toBe(false);
    expect(review.lines.filter((line) => line.account === 'CHARGEBACKS_IN_REVIEW')).toEqual([{ account: 'CHARGEBACKS_IN_REVIEW', direction: 'DEBIT', amountCents: 2_800, organizationId: ORG }]);
    expect(sum(review.lines, 'DEBIT')).toBe(sum(review.lines, 'CREDIT'));
  });

  it('un contracargo que sale entero de la hucha no deja nada en revisión ni abre caso', () => {
    const lines: JournalLine[] = [
      { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: 2_500, organizationId: ORG, initiativeId: 3 },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 2_500, organizationId: ORG }
    ];
    expect(toReviewLines(lines, ORG)).toEqual({ lines, inReviewCents: 0 });
  });

  it('solo se puede reclamar lo que llegó a la entidad: nunca lo que era de KORUM ni un cobro ya devuelto', () => {
    // 25 € de donación + 1,80 € de aportación voluntaria, liquidado: se reclaman los 25 €.
    expect(claimableCentsOf({ kind: 'SETTLED', inReviewCents: 2_680, fromEscrow: false, korumShareCents: 180 })).toBe(2_500);
    // Un comercio cuyo dinero se movió y salió de la hucha: todo lo que está en revisión era de la entidad (lo de KORUM se deshace aparte).
    expect(claimableCentsOf({ kind: 'SETTLED', inReviewCents: 10_000, fromEscrow: true, korumShareCents: 1_815 })).toBe(10_000);
    // Lo que queda en la bolsa Matching cubre el nivel: lo que está en revisión es solo de KORUM.
    expect(claimableCentsOf({ kind: 'SETTLED', inReviewCents: 1_500, fromEscrow: false, korumShareCents: 1_815 })).toBe(0);
    expect(claimableCentsOf({ kind: 'ALREADY_REFUNDED', inReviewCents: 2_680, fromEscrow: false, korumShareCents: 180 })).toBe(0);
  });

  it('reclamar solo existe en lo liquidado con algo que llegó a la entidad; ganar, solo si lo que está en revisión es el cobro entero', () => {
    expect(allowedOutcomes('SETTLED', 2_500, true, true, false)).toEqual(['WON', 'ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY']);
    expect(allowedOutcomes('SETTLED', 0, true, true, false)).toEqual(['WON', 'ASSUMED_BY_KORUM']);
    expect(allowedOutcomes('ALREADY_REFUNDED', 0, true, true, false)).toEqual(['WON', 'ASSUMED_BY_KORUM']);
    // Una entidad ya cerrada no recibe reclamaciones desde la plataforma (decisión 217): ganado o lo asume KORUM.
    expect(allowedOutcomes('SETTLED', 2_500, true, true, true)).toEqual(['WON', 'ASSUMED_BY_KORUM']);
    expect(allowedOutcomes('SETTLED', 5_000, false, true, true)).toEqual(['ASSUMED_BY_KORUM']);
    // Un comercio con parte del dinero en campañas abiertas o en su bolsa: ese resto ya se deshizo, así que «ganado» no se puede registrar todavía.
    expect(allowedOutcomes('SETTLED', 5_000, false, true, false)).toEqual(['ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY']);
    // La liquidación aprobada pero aún sin enviar (o fallida): todavía no se reclama a la entidad lo que quizá nunca reciba.
    expect(allowedOutcomes('SETTLED', 2_500, true, false, false)).toEqual(['WON', 'ASSUMED_BY_KORUM']);
  });

  it('cada cierre vacía la revisión y cuadra: ganado vuelve a PAYCOMET, asumido es pérdida, reclamado es deuda de la entidad y el resto pérdida', () => {
    const base = { amountCents: 2_680, organizationId: ORG };
    const won = resolutionLines({ ...base, outcome: 'WON', claimedCents: 0 });
    expect(won.map((line) => [line.account, line.direction, line.amountCents])).toEqual([['PSP_CLEARING', 'DEBIT', 2_680], ['CHARGEBACKS_IN_REVIEW', 'CREDIT', 2_680]]);
    const assumed = resolutionLines({ ...base, outcome: 'ASSUMED_BY_KORUM', claimedCents: 0 });
    expect(assumed.map((line) => [line.account, line.direction, line.amountCents])).toEqual([['CHARGEBACK_LOSSES', 'DEBIT', 2_680], ['CHARGEBACKS_IN_REVIEW', 'CREDIT', 2_680]]);
    const claimed = resolutionLines({ ...base, outcome: 'CLAIMED_FROM_ENTITY', claimedCents: 2_500 });
    expect(claimed.map((line) => [line.account, line.direction, line.amountCents])).toEqual([['ORG_CLAIMS_RECEIVABLE', 'DEBIT', 2_500], ['CHARGEBACK_LOSSES', 'DEBIT', 180], ['CHARGEBACKS_IN_REVIEW', 'CREDIT', 2_680]]);
    const whole = resolutionLines({ amountCents: 2_500, organizationId: ORG, outcome: 'CLAIMED_FROM_ENTITY', claimedCents: 2_500 });
    expect(whole.map((line) => line.account)).toEqual(['ORG_CLAIMS_RECEIVABLE', 'CHARGEBACKS_IN_REVIEW']);
    // Cuadran y llevan las dimensiones que exige cada cuenta (la entidad en la revisión y en la deuda).
    for (const lines of [won, assumed, claimed, whole]) expect(() => validateJournal({ idempotencyKey: 'chargeback:resolution:1', kind: 'CHARGEBACK_RESOLUTION', description: 'Cierre', organizationId: ORG, lines })).not.toThrow();
    expect(() => resolutionLines({ ...base, outcome: 'CLAIMED_FROM_ENTITY', claimedCents: 0 })).toThrow();
    expect(() => resolutionLines({ ...base, outcome: 'CLAIMED_FROM_ENTITY', claimedCents: 2_681 })).toThrow();
  });

  it('la tasa de PAYCOMET es un coste de KORUM que sale de su saldo en PAYCOMET', () => {
    expect(() => validateJournal({ idempotencyKey: 'payment:chargeback-fee:1', kind: 'CHARGEBACK_FEE', description: 'Tasa', organizationId: ORG, lines: chargebackFeeLines(ORG, 1_500) })).not.toThrow();
    expect(chargebackFeeLines(ORG, 1_500)).toEqual([
      { account: 'CHARGEBACK_FEES_EXPENSE', direction: 'DEBIT', amountCents: 1_500, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 1_500, organizationId: ORG }
    ]);
  });

  it('la decisión: explicación obligatoria (20 a 2.000 caracteres) y motivo de la lista solo al reclamar; ningún importe lo elige la consola', () => {
    const explanation = 'El evento se celebró: hay lecturas del QR en la puerta.';
    expect(chargebackDecisionSchema.safeParse({ outcome: 'WON', explanation }).success).toBe(true);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation }).success).toBe(true);
    // Sin motivo, o con uno que no es de KORUM, no se asume (decisión 224).
    expect(chargebackDecisionSchema.safeParse({ outcome: 'ASSUMED_BY_KORUM', explanation }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'ASSUMED_BY_KORUM', korumReason: 'EVENT_NOT_HELD', explanation }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: 'corto' }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: 'x'.repeat(2_001) }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'CLAIMED_FROM_ENTITY', explanation }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'CLAIMED_FROM_ENTITY', reason: 'NOT_A_REASON', explanation }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation }).success).toBe(true);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation, claimedCents: 99_999 }).success).toBe(false);
    expect(chargebackDecisionSchema.safeParse({ outcome: 'WON', reason: 'EVENT_NOT_HELD', explanation }).success).toBe(false);
    // La entidad la recibe por email: ni datos personales de nadie ni enlaces.
    for (const unsafe of ['La familia (familia@correo.example) dice que no fue.', 'Llamó desde el 600 123 456 para reclamar.', 'Pagó con la cuenta ES91 2100 0418 4502 0005 1332.', 'Su DNI 12345678Z no coincide con el titular.', 'Más información en www.ejemplo.com sobre el caso.']) {
      expect(chargebackDecisionSchema.safeParse({ outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: unsafe }).success, unsafe).toBe(false);
    }
    expect(chargebackDecisionSchema.parse({ outcome: 'WON', explanation: `  ${explanation}  ` })).toEqual({ outcome: 'WON', explanation });
    expect(chargebackReference(12)).toBe('CB-12');
  });
});

describe('QA-PAY17 · ¿ya le llegó a la entidad? (solo entonces se le reclama)', () => {
  /** Una base de datos de mentira con las liquidaciones que interesan: de campaña (por iniciativa) y a medio enviar (de campaña y del Fondo). */
  const fakeDb = (rows: { executed: number[]; campaignSending: string[]; fundSending: string[] }) =>
    ({
      escrowPayout: {
        findMany: async ({ where }: { where: { status?: unknown } }) =>
          where.status === 'EXECUTED' ? rows.executed.map((initiativeId) => ({ initiativeId })) : rows.campaignSending.map((organizationId) => ({ organizationId }))
      },
      activityFundPayout: { findMany: async () => rows.fundSending.map((organizationId) => ({ organizationId })) }
    }) as unknown as Db;
  const origin = (overrides: Partial<{ initiativeId: number; fromEscrow: boolean; sponsored: boolean }> = {}) => ({ initiativeId: 1, organizationId: ORG, fromEscrow: false, sponsored: false, ...overrides });

  it('una campaña: solo con su liquidación hecha', async () => {
    expect((await deliveredByCase(fakeDb({ executed: [1], campaignSending: [], fundSending: [] }), [origin()]))(origin())).toBe(true);
    expect((await deliveredByCase(fakeDb({ executed: [], campaignSending: [ORG], fundSending: [] }), [origin()]))(origin())).toBe(false);
  });

  it('un comercio de esa campaña: además, sin una liquidación del Fondo a medio enviar (su IVA de la entidad pudo ir por ahí); una donación no depende del Fondo', async () => {
    const db = fakeDb({ executed: [1], campaignSending: [], fundSending: [ORG] });
    expect((await deliveredByCase(db, [origin({ sponsored: true })]))(origin({ sponsored: true }))).toBe(false);
    expect((await deliveredByCase(db, [origin()]))(origin())).toBe(true);
  });

  it('un comercio cuyo dinero llegó por otras campañas o por el Fondo: sin ninguna liquidación de la entidad a medio enviar', async () => {
    const moved = origin({ fromEscrow: true, sponsored: true });
    expect((await deliveredByCase(fakeDb({ executed: [], campaignSending: [], fundSending: [] }), [moved]))(moved)).toBe(true);
    expect((await deliveredByCase(fakeDb({ executed: [], campaignSending: [ORG], fundSending: [] }), [moved]))(moved)).toBe(false);
    expect((await deliveredByCase(fakeDb({ executed: [], campaignSending: [], fundSending: [ORG] }), [moved]))(moved)).toBe(false);
  });
});

describe('QA-PAY17 · la explicación que se comprueba antes de enviarla', () => {
  it('corta, sin mirar sus datos; larga, con dato personal o sin él', () => {
    expect(explanationProblem('  corta  ')).toEqual({ normalized: 'corta', short: true, unsafe: false });
    expect(explanationProblem('Escribid a alguien@example.com cuanto antes, por favor')).toMatchObject({ short: false, unsafe: true });
    expect(explanationProblem('La disputa se perdió por falta de documentos del pago')).toEqual({ normalized: 'La disputa se perdió por falta de documentos del pago', short: false, unsafe: false });
  });
});

describe('QA-PAY17 · formulario de cierre en la consola', () => {
  const mount = (props: Partial<Parameters<typeof ChargebackDecision>[0]> = {}) =>
    renderWithIntl(
      <ToastProvider>
        <ChargebackDecision
          caseId={12}
          reference="CB-12"
          outcomes={['WON', 'ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY']}
          korumReasons={['DUPLICATE_CHARGE', 'PLATFORM_ERROR', 'DEFENSE_NOT_SUBMITTED', 'OTHER_KORUM_FAULT']}
          claimableCents={2_500}
          feeCents={1_500}
          {...props}
        />
      </ToastProvider>
    );

  it('sin reclamación posible solo ofrece ganar o asumir, y avisa de que la entidad no recibe el resultado', () => {
    mount({ outcomes: ['WON', 'ASSUMED_BY_KORUM'], korumReasons: ['NOTHING_REACHED_ENTITY'], claimableCents: 0 });
    expect(screen.queryByTestId('chargeback-outcome-12-CLAIMED_FROM_ENTITY')).toBeNull();
    fireEvent.click(screen.getByTestId('chargeback-outcome-12-ASSUMED_BY_KORUM'));
    expect(screen.getByText(/A la entidad no se le avisa/)).toBeTruthy();
  });

  it('reclamar enseña el importe con la comisión de PAYCOMET y su IVA (decisión 225), propone «Disputa perdida», exige el motivo y la explicación, y envía solo resultado, motivo y explicación', async () => {
    resolveAction.mockResolvedValueOnce({ status: 'DONE', outcome: 'CLAIMED_FROM_ENTITY', entityNotified: true });
    mount();
    fireEvent.click(screen.getByTestId('chargeback-outcome-12-CLAIMED_FROM_ENTITY'));
    // 25,00 € que llegaron + 15,00 € de comisión + 3,15 € de su IVA.
    expect(screen.getByText(/Reclamar a la entidad 43,15/)).toBeTruthy();
    expect(screen.getByTestId('chargeback-claim-total-12').textContent).toContain('15,00');
    expect(screen.getByTestId('chargeback-claim-total-12').textContent).toContain('3,15');
    expect((screen.getByTestId('chargeback-reason-12') as HTMLSelectElement).value).toBe('DISPUTE_LOST');
    fireEvent.change(screen.getByTestId('chargeback-reason-12'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('chargeback-submit-12'));
    expect(screen.getByText('Elige el motivo de la reclamación.')).toBeTruthy();
    expect(screen.getByText('Escribe al menos 20 caracteres.')).toBeTruthy();
    expect(resolveAction).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('chargeback-reason-12'), { target: { value: 'EVENT_NOT_HELD' } });
    fireEvent.change(screen.getByTestId('chargeback-explanation-12'), { target: { value: '  El evento no se celebró en la fecha anunciada.  ' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('chargeback-submit-12'));
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(resolveAction).toHaveBeenCalledWith({ caseId: 12, decision: { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: 'El evento no se celebró en la fecha anunciada.' } });
  });

  it('sin comisión de PAYCOMET (0 €) se reclama solo lo que llegó, sin IVA ni factura', () => {
    mount({ feeCents: 0 });
    fireEvent.click(screen.getByTestId('chargeback-outcome-12-CLAIMED_FROM_ENTITY'));
    expect(screen.getByText(/Reclamar a la entidad 25,00/)).toBeTruthy();
    expect(screen.getByText(/solo se reclama lo que llegó a la campaña, sin IVA ni factura/)).toBeTruthy();
  });

  it('que lo asuma KORUM pide uno de sus motivos (decisión 224) y lo envía', async () => {
    resolveAction.mockResolvedValueOnce({ status: 'DONE', outcome: 'ASSUMED_BY_KORUM', entityNotified: true });
    mount();
    fireEvent.click(screen.getByTestId('chargeback-outcome-12-ASSUMED_BY_KORUM'));
    fireEvent.change(screen.getByTestId('chargeback-explanation-12'), { target: { value: 'PAYCOMET cobró dos veces el mismo pedido.' } });
    fireEvent.click(screen.getByTestId('chargeback-submit-12'));
    expect(screen.getByText('Elige por qué lo asume KORUM.')).toBeTruthy();
    expect(resolveAction).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('chargeback-korum-reason-12'), { target: { value: 'DUPLICATE_CHARGE' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('chargeback-submit-12'));
    });
    expect(resolveAction).toHaveBeenCalledWith({ caseId: 12, decision: { outcome: 'ASSUMED_BY_KORUM', korumReason: 'DUPLICATE_CHARGE', explanation: 'PAYCOMET cobró dos veces el mismo pedido.' } });
  });

  it('si caducó el segundo factor lo dice con el enlace; si otra persona lo cerró, ofrece recargar', async () => {
    resolveAction.mockResolvedValueOnce({ status: 'REAUTH_REQUIRED' });
    mount();
    fireEvent.click(screen.getByTestId('chargeback-outcome-12-WON'));
    fireEvent.change(screen.getByTestId('chargeback-explanation-12'), { target: { value: 'PAYCOMET ha devuelto el importe el 20 de abril.' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('chargeback-submit-12'));
    });
    expect(await screen.findByText(/hace falta volver a pasar el segundo factor/)).toBeTruthy();
    expect(screen.getByText('Pasar el segundo factor')).toBeTruthy();
    resolveAction.mockResolvedValueOnce({ status: 'REJECTED', reason: 'NOT_OPEN', fields: [] });
    await act(async () => {
      fireEvent.click(screen.getByTestId('chargeback-submit-12'));
    });
    expect(await screen.findByText(/Otra persona ya ha cerrado este caso/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Recargar' })).toBeTruthy();
  });
});
