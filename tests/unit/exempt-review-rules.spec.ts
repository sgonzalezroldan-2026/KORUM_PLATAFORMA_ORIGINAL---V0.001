import { describe, expect, it } from 'vitest';
import { JOB_SPECS } from '@/core/jobs/job-schedule';
import { dashboardExemptReview } from '@/core/panel/dashboard';
import {
  activityDateValid,
  earliestCloseOnForReview,
  EMPTY_EXEMPT_PURPOSE,
  EXEMPT_REVIEW_PUBLISH_HOUR_UTC,
  exemptDecisionSchema,
  exemptPurposeBlockers,
  needsExemptReview,
  reviewDaysLeft,
  reviewDeadlineFrom,
  storedExemptPurpose,
  textChangedSinceReview
} from '@/core/studio/exempt-review-rules';
import { draftFromStoredInitiative } from '@/core/studio/stored-draft';
import { blankStudioDraft, studioDraftSchema } from '@/core/studio/studio-draft';
import { exemptFingerprint } from '@/services/panel/exempt-review.service';

/**
 * QA-FIN14 · Revisión de las campañas al 0 % (Sprint 5.18a3, decisiones 138 a 143): qué pasa por revisión, sus plazos, lo que se declara, la decisión del
 * Super-Admin, la marca de texto cambiado, la huella que permite publicar una aprobación sin volver a revisión y lo que enseña la tarjeta del panel.
 */

// 29 de noviembre de 2026 a las 21:00 en España (20:00 UTC).
const NOW = new Date('2026-11-29T20:00:00Z');
const purpose = { type: 'TRIP_OR_CAMP' as const, payeeName: 'Albergue Sierra Azul', activityOn: '2027-01-20' };

describe('QA-FIN14 · qué pasa por la revisión', () => {
  it('solo una campaña con presupuesto calculada al 0 % por su categoría y con meta', () => {
    expect(needsExemptReview({ format: 'BUDGET' }, { kind: 'BUDGET', categoryExempt: true, goalCents: 90_000 })).toBe(true);
    expect(needsExemptReview({ format: 'BUDGET' }, { kind: 'BUDGET', categoryExempt: false, goalCents: 90_000 })).toBe(false);
    expect(needsExemptReview({ format: 'BUDGET' }, { kind: 'BUDGET', categoryExempt: true, goalCents: 0 })).toBe(false);
    // Entradas y vales no: su exención es por diseño.
    expect(needsExemptReview({ format: 'TICKETING' }, { kind: 'TICKETING', goalCents: 90_000 })).toBe(false);
    expect(needsExemptReview({ format: 'TICKETING' }, { kind: 'VOUCHER', goalCents: 90_000 })).toBe(false);
  });

  it('el plazo acaba en la última pasada de la tarea diaria dentro de los 5 días, que es la que la publica sola', () => {
    // Enviada el 29 a las 20:00 UTC: los 5 días acaban el 4 a las 20:00; la última pasada antes es la del 4 a las 05:00 UTC.
    const deadline = reviewDeadlineFrom(NOW);
    expect(deadline.toISOString()).toBe('2026-12-04T05:00:00.000Z');
    // Enviada a las 04:00 UTC: la pasada del quinto día (05:00) ya se pasa de los 5 días; vale la del cuarto.
    expect(reviewDeadlineFrom(new Date('2026-11-29T04:00:00Z')).toISOString()).toBe('2026-12-03T05:00:00.000Z');
    // Enviada justo a las 05:00 UTC: la pasada del quinto día cae en el límite.
    expect(reviewDeadlineFrom(new Date('2026-11-29T05:00:00Z')).toISOString()).toBe('2026-12-04T05:00:00.000Z');
    expect(reviewDaysLeft(deadline, NOW)).toBe(5);
    expect(reviewDaysLeft(deadline, new Date('2026-12-03T10:00:00Z'))).toBe(1);
    expect(reviewDaysLeft(deadline, new Date('2026-12-04T06:00:00Z'))).toBe(0);
  });

  it('la hora del plazo es la de la pasada diaria de CAMPAIGN_EXPIRY', () => {
    expect(JOB_SPECS.CAMPAIGN_EXPIRY.cron).toBe(`0 ${EXEMPT_REVIEW_PUBLISH_HOUR_UTC} * * *`);
  });

  it('la campaña debe cerrar al menos 12 días después de hoy (5 de revisión y 7 para recaudar)', () => {
    expect(earliestCloseOnForReview(NOW)).toBe('2026-12-11');
    expect(exemptPurposeBlockers({ closesOn: '2026-12-10' }, purpose, NOW)).toEqual(['CLOSING_TOO_SOON_FOR_REVIEW']);
    expect(exemptPurposeBlockers({ closesOn: '2026-12-11' }, purpose, NOW)).toEqual([]);
  });
});

describe('QA-FIN14 · el destino declarado', () => {
  it('pide el destino y a quién se pagará; la fecha solo en las actividades con fecha', () => {
    expect(exemptPurposeBlockers({ closesOn: '2027-01-15' }, null, NOW)).toEqual(['EXEMPT_PURPOSE_MISSING', 'EXEMPT_PAYEE_MISSING']);
    expect(exemptPurposeBlockers({ closesOn: '2027-01-15' }, { ...purpose, payeeName: ' A ' }, NOW)).toEqual(['EXEMPT_PAYEE_MISSING']);
    expect(exemptPurposeBlockers({ closesOn: '2027-01-15' }, { ...purpose, activityOn: null }, NOW)).toEqual(['EXEMPT_ACTIVITY_DATE_MISSING']);
    // Una beca o una donación no tienen por qué tener fecha.
    expect(exemptPurposeBlockers({ closesOn: '2027-01-15' }, { type: 'SCHOLARSHIP', payeeName: 'Comedor escolar', activityOn: null }, NOW)).toEqual([]);
    expect(exemptPurposeBlockers({ closesOn: '2027-01-15' }, { type: 'NGO_DONATION', payeeName: 'Banco de alimentos', activityOn: null }, NOW)).toEqual([]);
  });

  it('la fecha de la actividad: un día real, desde hoy y como mucho dentro de dos años', () => {
    expect(activityDateValid('2026-11-29', NOW)).toBe(true);
    expect(activityDateValid('2026-11-28', NOW)).toBe(false);
    expect(activityDateValid('2027-02-30', NOW)).toBe(false);
    expect(activityDateValid('2028-11-28', NOW)).toBe(true);
    expect(activityDateValid('2028-12-01', NOW)).toBe(false);
    expect(exemptPurposeBlockers({ closesOn: '2027-01-15' }, { ...purpose, activityOn: '2026-11-01' }, NOW)).toEqual(['EXEMPT_ACTIVITY_DATE_INVALID']);
  });

  it('se guarda vacío fuera de una categoría al 0 % y sin espacios de más dentro', () => {
    expect(storedExemptPurpose(purpose, false)).toEqual({ exemptPurposeType: null, exemptPayeeName: null, exemptActivityOn: null });
    expect(storedExemptPurpose({ ...purpose, payeeName: '  Albergue  ' }, true)).toEqual({ exemptPurposeType: 'TRIP_OR_CAMP', exemptPayeeName: 'Albergue', exemptActivityOn: '2027-01-20' });
    expect(storedExemptPurpose(EMPTY_EXEMPT_PURPOSE, true)).toEqual({ exemptPurposeType: null, exemptPayeeName: null, exemptActivityOn: null });
  });

  it('el borrador lo admite opcional y rechaza caracteres que disfrazan el texto', () => {
    const base = blankStudioDraft('BUDGET', 'SCHOOL', '2027-01-15');
    expect(studioDraftSchema.safeParse(base).success).toBe(true);
    expect(studioDraftSchema.safeParse({ ...base, exemptPurpose: purpose }).success).toBe(true);
    expect(studioDraftSchema.safeParse({ ...base, exemptPurpose: { ...purpose, payeeName: 'Albergue‮odnum' } }).success).toBe(false);
    expect(studioDraftSchema.safeParse({ ...base, exemptPurpose: { ...purpose, type: 'TOLDOS' } }).success).toBe(false);
  });
});

describe('QA-FIN14 · la decisión del Super-Admin', () => {
  it('aprobar admite una nota opcional; rechazar exige un motivo de la lista y un texto de al menos 10 caracteres', () => {
    expect(exemptDecisionSchema.safeParse({ decision: 'APPROVE' }).success).toBe(true);
    expect(exemptDecisionSchema.safeParse({ decision: 'APPROVE', note: 'Todo en orden' }).success).toBe(true);
    expect(exemptDecisionSchema.safeParse({ decision: 'REJECT', reason: 'NOT_IN_CATEGORY', note: 'Son toldos: van por tramos.' }).success).toBe(true);
    expect(exemptDecisionSchema.safeParse({ decision: 'REJECT', reason: 'NOT_IN_CATEGORY', note: 'Corto' }).success).toBe(false);
    expect(exemptDecisionSchema.safeParse({ decision: 'REJECT', reason: 'BECAUSE', note: 'Un motivo que no existe.' }).success).toBe(false);
    expect(exemptDecisionSchema.safeParse({ decision: 'REJECT', note: 'Falta el motivo de la lista.' }).success).toBe(false);
  });
});

describe('QA-FIN14 · huella y texto cambiado', () => {
  const stored = {
    title: 'Colonias de 5º',
    description: 'Tres días en la sierra',
    category: 'Comunidad y Viajes',
    stage: 'Primaria',
    costMatCents: 80_000,
    costInstCents: 0,
    contingencyBps: 1000,
    rewardText: 'Tarde de cine',
    exemptPurposeType: 'TRIP_OR_CAMP',
    exemptPayeeName: 'Albergue Sierra Azul',
    exemptActivityOn: '2027-01-20'
  };

  it('la huella cambia con el texto, el presupuesto o el destino, y no con espacios de más', () => {
    const base = exemptFingerprint(stored);
    expect(exemptFingerprint({ ...stored, title: ' Colonias de 5º ' })).toBe(base);
    expect(exemptFingerprint({ ...stored, description: 'Tres días en la playa' })).not.toBe(base);
    expect(exemptFingerprint({ ...stored, costMatCents: 90_000 })).not.toBe(base);
    expect(exemptFingerprint({ ...stored, exemptPayeeName: 'Otro albergue' })).not.toBe(base);
    expect(exemptFingerprint({ ...stored, exemptActivityOn: null })).not.toBe(base);
    // El premio del reto también es público: cambiarlo cambia la huella.
    expect(exemptFingerprint({ ...stored, rewardText: 'Viaje a Disney' })).not.toBe(base);
  });

  it('marca el texto cambiado desde la revisión', () => {
    expect(textChangedSinceReview({ title: 'A', description: 'B' }, { title: 'A', description: 'B ' })).toBe(false);
    expect(textChangedSinceReview({ title: 'A', description: 'B' }, { title: 'A', description: 'Otra cosa' })).toBe(true);
    expect(textChangedSinceReview({ title: 'A', description: 'B', rewardText: 'Cine' }, { title: 'A', description: 'B', rewardText: 'Otra cosa' })).toBe(true);
    expect(textChangedSinceReview({ title: 'A', description: 'B', rewardText: null }, { title: 'A', description: 'B', rewardText: null })).toBe(false);
  });

  it('el borrador guardado lleva su destino declarado', () => {
    const draft = draftFromStoredInitiative(
      {
        id: 7,
        status: 'BUDGETING',
        format: 'BUDGET',
        closesAt: new Date('2027-01-15T22:59:00Z'),
        showPublicBreakdown: true,
        plaqueEnabled: false,
        rewardEnabled: false,
        targetFamiliesPerCourse: 35,
        ticketSubtype: null,
        ticketPriceCents: null,
        ticketMax: null,
        ticketFeeMode: null,
        ticketVenue: null,
        voucherValidUntil: null,
        voucherNoProductEnabled: false,
        voucherTargetCount: null,
        ...stored,
        exemptPurposeType: 'TRIP_OR_CAMP'
      },
      { firstReward: '' }
    );
    expect(draft.closesOn).toBe('2027-01-15');
    expect(draft.exemptPurpose).toEqual({ type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: '2027-01-20' });
  });
});

describe('QA-FIN14 · la tarjeta del cuadro de mandos', () => {
  const base = { status: 'BUDGETING', exemptReviewDeadlineAt: null, exemptReviews: [] as Array<{ status: string; publishedAt: Date | null; publishFailure: string | null }> };
  it('en revisión, no aprobada o aprobada sin publicar; nada en otro caso', () => {
    expect(dashboardExemptReview({ ...base, exemptReviewDeadlineAt: new Date('2026-12-04T20:00:00Z') })).toEqual({ state: 'PENDING', deadlineIso: '2026-12-04T20:00:00.000Z' });
    expect(dashboardExemptReview({ ...base, exemptReviews: [{ status: 'REJECTED', publishedAt: null, publishFailure: null }] })).toEqual({ state: 'REJECTED' });
    expect(dashboardExemptReview({ ...base, exemptReviews: [{ status: 'APPROVED', publishedAt: null, publishFailure: 'CLOSING_PAST' }] })).toEqual({ state: 'NOT_PUBLISHED', automatic: false });
    expect(dashboardExemptReview({ ...base, exemptReviews: [{ status: 'AUTO_APPROVED', publishedAt: null, publishFailure: 'QUOTA' }] })).toEqual({ state: 'NOT_PUBLISHED', automatic: true });
    expect(dashboardExemptReview({ ...base, exemptReviews: [{ status: 'WITHDRAWN', publishedAt: null, publishFailure: null }] })).toBeNull();
    expect(dashboardExemptReview({ ...base, status: 'FUNDRAISING', exemptReviewDeadlineAt: null })).toBeNull();
  });
});
