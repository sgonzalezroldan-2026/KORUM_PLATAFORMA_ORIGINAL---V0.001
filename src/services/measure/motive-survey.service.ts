import { z } from 'zod';
import { JUST_PAID_MS, SUPPORT_MOTIVES } from '@/core/measure/funnel-rules';
import { inTransaction, type Db } from '@/lib/db';
import { madridMonth } from './funnel-counter.service';

/**
 * La pregunta de después de pagar una donación, «¿Qué te ha animado a aportar?» (Sprint 5.26, R-28; decisión 264). Cinco respuestas cerradas y «Ahora no». **No se guarda quién
 * contesta ni qué contesta junto a su pago**: la respuesta suma uno a un total por mes y respuesta de toda la plataforma (`MotiveCounter`, sin iniciativa, entidad ni día) y el
 * pago solo guarda *que ya se preguntó* (`Contribution.motiveAsked`, sin hora), para no volver a preguntar ni dejar contestar dos veces. Quien contesta lo demuestra con el
 * enlace firmado de su propio pago.
 */

export const motiveAnswerSchema = z.object({
  orgSlug: z.string().trim().min(1).max(80),
  initiativeId: z.number().int().min(1).max(2_147_483_647),
  order: z.string().trim().min(1).max(60),
  signature: z.string().trim().min(1).max(200),
  /** `SKIP` es «Ahora no»: cierra la pregunta sin sumar nada. */
  answer: z.enum([...SUPPORT_MOTIVES, 'SKIP'])
});
export type MotiveAnswerInput = z.infer<typeof motiveAnswerSchema>;

export type MotiveAnswerResult = 'ANSWERED' | 'ALREADY_ANSWERED' | 'NOT_FOUND';

/** Pagos que de verdad se hicieron: un cobro pendiente o fallido no contesta nada. */
const PAID_STATUSES = ['COMPLETED', 'REFUND_PENDING', 'REFUNDED', 'CHARGEBACK'] as const;

/** `signatureValid` lo comprueba quien llama con el secreto del servidor (`verifyCheckoutResult`); aquí solo se aplica la respuesta. */
export async function answerMotiveSurvey(db: Db, input: MotiveAnswerInput, signatureValid: boolean, now: Date): Promise<MotiveAnswerResult> {
  if (!signatureValid) return 'NOT_FOUND';
  return inTransaction(db, async (tx) => {
    const contribution = await tx.contribution.findFirst({
      where: { paycometOrder: input.order, initiativeId: input.initiativeId, type: 'DONATION', status: { in: [...PAID_STATUSES] }, createdAt: { gte: new Date(now.getTime() - JUST_PAID_MS) }, organization: { slug: input.orgSlug, archivedAt: null } },
      select: { id: true }
    });
    if (!contribution) return 'NOT_FOUND';
    // Una sola respuesta por pago, también con dos envíos a la vez: gana el que consigue marcar el pago.
    const { count } = await tx.contribution.updateMany({ where: { id: contribution.id, motiveAsked: false }, data: { motiveAsked: true } });
    if (count !== 1) return 'ALREADY_ANSWERED';
    if (input.answer !== 'SKIP') {
      const month = madridMonth(now);
      await tx.motiveCounter.upsert({
        where: { month_motive: { month, motive: input.answer } },
        create: { month, motive: input.answer, count: 1 },
        update: { count: { increment: 1 } }
      });
    }
    return 'ANSWERED';
  });
}
