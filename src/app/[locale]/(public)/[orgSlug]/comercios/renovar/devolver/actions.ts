'use server';

import { headers } from 'next/headers';
import { after } from 'next/server';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { buildJobDeps } from '@/core/jobs/job-deps';
import { reportError } from '@/lib/error-reporting';
import { getPrisma } from '@/lib/prisma';
import { trustedClientIp } from '@/lib/trusted-ip';
import { buildOutboxDeps } from '@/services/email/outbox-deps';
import { dispatchOutbox } from '@/services/email/outbox-processor';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';
import { executePendingRefund } from '@/services/payments/payment-reversals';
import { refundDuplicateRenewal, SponsorLinkError } from '@/services/sponsors/sponsor-links.service';
import type { SponsorLinkResult } from '../../baja/actions';

/**
 * Recuperar el segundo pago de una renovación desde el botón del email (Sprint 5.16c, decisión 25). Qué renovación sale del enlace firmado y de la base, nunca de lo
 * que envía el navegador. La devolución queda aprobada con su rectificativa y se pide a PAYCOMET justo después, desde `after()`; si no se puede, la recoge la tarea
 * `MASS_REFUND`, como cualquier devolución pendiente.
 */

const payloadSchema = z.object({ orgSlug: z.string().min(1).max(80), token: z.string().min(10).max(120) });

export async function refundDuplicateRenewalAction(_previous: SponsorLinkResult | null, form: FormData): Promise<SponsorLinkResult> {
  const parsed = payloadSchema.safeParse({ orgSlug: form.get('orgSlug'), token: form.get('token') });
  if (!parsed.success) return { status: 'ERROR', reason: 'INVALID_LINK' };
  const requestHeaders = await headers();
  const ip = trustedClientIp((name) => requestHeaders.get(name));
  const db = getPrisma();
  try {
    const { contributionId } = await refundDuplicateRenewal({ db, secret: getEnv().DATA_HMAC_SECRET, ip, invoicing: await loadInvoicingContext(db) }, parsed.data.orgSlug, parsed.data.token);
    after(async () => {
      try {
        const deps = buildJobDeps(db);
        const result = await executePendingRefund(db, await deps.paymentProvider(), contributionId, await deps.refundOriginalIp());
        // «Devolución realizada» sale al momento, no con la tarea de la bandeja.
        if (result.refunded) {
          const pending = await db.outboxMessage.findMany({ where: { idempotencyKey: `refund.issued:${contributionId}`, status: 'PENDING' }, select: { id: true } });
          if (pending.length > 0) await dispatchOutbox(db, buildOutboxDeps(db), { ids: pending.map((row) => row.id), limit: pending.length });
        }
      } catch (error) {
        reportError(error, { stage: 'sponsor-duplicate-refund', contributionId });
      }
    });
    return { status: 'OK' };
  } catch (error) {
    if (error instanceof SponsorLinkError) return { status: 'ERROR', reason: error.reason };
    throw error;
  }
}
