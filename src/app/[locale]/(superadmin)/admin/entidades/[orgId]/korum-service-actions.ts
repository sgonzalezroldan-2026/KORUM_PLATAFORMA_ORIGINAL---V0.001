'use server';

import { z } from 'zod';
import { serviceReference } from '@/core/finance/korum-payment-rules';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { requestKorumService, ServiceRequestError, withdrawKorumService, type ServiceRequestRejection } from '@/services/admin/korum-services.service';

/**
 * Pedir a una entidad que pague un servicio de KORUM, o retirarlo mientras no esté pagado (Sprint 5.20c4, decisiones 233 y 234), desde su ficha 360º. Pide el
 * Super-Admin verificado (segundo factor de hace menos de 10 minutos); quien actúa sale de la sesión. El concepto y la base los comprueba el servidor y el IVA lo
 * calcula él. La respuesta no cuenta más de lo necesario.
 */

export type KorumServiceActionResult =
  | { status: 'DONE'; reference: string }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: ServiceRequestRejection; fields: string[] };

const requestInput = z.object({ organizationId: z.string().min(1).max(64), service: z.unknown() }).strict();
const withdrawInput = z.object({ organizationId: z.string().min(1).max(64), serviceId: z.number().int().positive().max(2_147_483_647), withdrawal: z.unknown() }).strict();

export async function requestKorumServiceAction(payload: unknown): Promise<KorumServiceActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('korum_service.request');
    const parsed = requestInput.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const created = await requestKorumService(getPrisma(), actor, parsed.data.organizationId, parsed.data.service, new Date(), await currentRequestMeta());
    return { status: 'DONE', reference: created.reference };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ServiceRequestError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

export async function withdrawKorumServiceAction(payload: unknown): Promise<KorumServiceActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('korum_service.withdraw');
    const parsed = withdrawInput.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    await withdrawKorumService(getPrisma(), actor, parsed.data.organizationId, parsed.data.serviceId, parsed.data.withdrawal, new Date(), await currentRequestMeta());
    return { status: 'DONE', reference: serviceReference(parsed.data.serviceId) };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof ServiceRequestError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}
