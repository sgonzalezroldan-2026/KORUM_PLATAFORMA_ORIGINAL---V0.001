'use server';

import { headers } from 'next/headers';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getPrisma } from '@/lib/prisma';
import { trustedClientIp } from '@/lib/trusted-ip';
import { optOutOfRenewalEmails, SponsorLinkError, type SponsorLinkRejection } from '@/services/sponsors/sponsor-links.service';

/**
 * Baja de los emails de renovación desde el enlace de cada email (Sprint 5.16c, LSSI art. 21.2, decisión 122). Qué comercio y de qué entidad salen del enlace
 * firmado y de la base, nunca de lo que envía el navegador. Con límite de intentos por red.
 */

export type SponsorLinkResult = { status: 'OK' } | { status: 'ERROR'; reason: SponsorLinkRejection | 'FAILED' };

const payloadSchema = z.object({ orgSlug: z.string().min(1).max(80), token: z.string().min(10).max(120) });

/** Lo que envía el formulario (también sin JavaScript): la entidad y el enlace, en campos ocultos. */
const linkFormPayload = (form: FormData) => ({ orgSlug: form.get('orgSlug'), token: form.get('token') });

export async function optOutOfRenewalEmailsAction(_previous: SponsorLinkResult | null, form: FormData): Promise<SponsorLinkResult> {
  const parsed = payloadSchema.safeParse(linkFormPayload(form));
  if (!parsed.success) return { status: 'ERROR', reason: 'INVALID_LINK' };
  const requestHeaders = await headers();
  const ip = trustedClientIp((name) => requestHeaders.get(name));
  try {
    await optOutOfRenewalEmails({ db: getPrisma(), secret: getEnv().DATA_HMAC_SECRET, ip }, parsed.data.orgSlug, parsed.data.token);
    return { status: 'OK' };
  } catch (error) {
    if (error instanceof SponsorLinkError) return { status: 'ERROR', reason: error.reason };
    throw error;
  }
}
