'use server';

import { getEnv } from '@/config/env';
import { verifyCheckoutResult } from '@/core/checkout/checkout-rules';
import { getPrisma } from '@/lib/prisma';
import { answerMotiveSurvey, motiveAnswerSchema, type MotiveAnswerResult } from '@/services/measure/motive-survey.service';

/**
 * Respuesta a «¿Qué te ha animado a aportar?» en la vuelta del pago (Sprint 5.26, R-28; decisión 264). Quien contesta demuestra que el pago es suyo con el mismo enlace
 * firmado que enseña su pantalla (`pedido` y `sig`); la entidad y la iniciativa se comprueban por el pedido. Una respuesta mal formada responde como un pago que no existe.
 */
export async function answerMotiveAction(payload: unknown): Promise<MotiveAnswerResult> {
  const parsed = motiveAnswerSchema.safeParse(payload);
  if (!parsed.success) return 'NOT_FOUND';
  const valid = verifyCheckoutResult(getEnv().DATA_HMAC_SECRET, parsed.data.order, parsed.data.signature);
  return answerMotiveSurvey(getPrisma(), parsed.data, valid, new Date());
}
