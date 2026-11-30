import { z } from 'zod';
import { studioDraftSchema } from '@/core/studio/studio-draft';
import { tariffTermsSchema } from '@/core/studio/tariff-terms';

/**
 * Lo que llega del navegador al publicar desde el Estudio, separado de `studio.service.ts` para que cada módulo quede por debajo de las 300 líneas (Regla 04 §3).
 *
 * - `expectedGoalCents`: la meta que vio quien publica (si los cupos cambiaron entretanto, no se publica una cifra distinta).
 * - `tariffAccepted` y `expectedTerms` (Sprint 5.18, decisión 87): quien firma acepta expresamente las condiciones económicas que se le enseñaron; el servidor las
 *   vuelve a calcular y solo publica si coinciden. Nunca calcula con ellas.
 * - `purposeCommitment` (Sprint 5.19, decisión 150): quien publica una campaña, un evento o una venta de vales se compromete a destinar lo recaudado solo a lo
 *   que describe. Sin él no se publica (`PURPOSE_COMMITMENT_MISSING`); queda guardado con lo aceptado.
 * - `exemptCommitment`: en una campaña al 0 %, quien firma se compromete a destinar lo recaudado solo a lo declarado (condiciones para entidades §6.1). Es el
 *   mismo compromiso, con su destino declarado: al enviarla a revisión vale por los dos.
 */
export const publishInputSchema = z
  .object({
    draft: studioDraftSchema,
    expectedGoalCents: z.number().int().min(0),
    tariffAccepted: z.literal(true),
    expectedTerms: tariffTermsSchema,
    purposeCommitment: z.literal(true).optional(),
    exemptCommitment: z.literal(true).optional()
  })
  .strict();

/** Las tarifas cambiaron entre la pizarra aceptada y la publicación (el Super-Admin guardó a la vez): no se publica con unas que ya no son las vigentes. */
export class TariffChangedError extends Error {
  constructor(readonly initiativeId: number) {
    super(`Las tarifas de la entidad han cambiado mientras se publicaba la campaña ${initiativeId}.`);
    this.name = 'TariffChangedError';
  }
}

/** La meta máxima de la entidad bajó mientras se publicaba (Sprint 5.18b, decisión 146): releída con la fila de la entidad bloqueada, la meta ya no cabe. */
export class GoalAboveCapError extends Error {
  constructor(readonly initiativeId: number) {
    super(`La meta de la campaña ${initiativeId} pasa de la meta máxima de su entidad.`);
    this.name = 'GoalAboveCapError';
  }
}
