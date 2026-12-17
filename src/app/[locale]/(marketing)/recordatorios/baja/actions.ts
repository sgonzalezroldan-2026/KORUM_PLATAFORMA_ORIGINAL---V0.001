'use server';

import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getPrisma } from '@/lib/prisma';
import { optOutFromReminderLink } from '@/services/account/entity-reminder-preference.service';

/** La baja desde el enlace de un recordatorio (LSSI art. 21.2): quién es sale del enlace firmado, nunca de otro dato del formulario. */

export type ReminderOptOutResult = { status: 'OK' } | { status: 'ERROR' };

const tokenSchema = z.string().min(10).max(200);

export async function optOutOfRemindersAction(_previous: ReminderOptOutResult | null, form: FormData): Promise<ReminderOptOutResult> {
  const parsed = tokenSchema.safeParse(form.get('token'));
  if (!parsed.success) return { status: 'ERROR' };
  return (await optOutFromReminderLink(getPrisma(), getEnv().DATA_HMAC_SECRET, parsed.data)) ? { status: 'OK' } : { status: 'ERROR' };
}
