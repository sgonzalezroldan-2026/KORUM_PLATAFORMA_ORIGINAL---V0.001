'use server';

import { currentRequestMeta, getSessionActor } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { TenantAccessError } from '@/repositories/tenant-guard';
import { acceptConsoleConfidentiality } from '@/services/admin/console-confidentiality.service';

export type ConfidentialityActionResult = { status: 'ACCEPTED' } | { status: 'FORBIDDEN' };

/**
 * Aceptar el compromiso de confidencialidad de la consola (decisión 94, `L-059`). La cuenta y el rol salen de la sesión, nunca del navegador; el servicio exige el
 * Super-Admin con el segundo factor de esta sesión, como abrir la consola.
 */
export async function acceptConsoleConfidentialityAction(): Promise<ConfidentialityActionResult> {
  try {
    await acceptConsoleConfidentiality(getPrisma(), await getSessionActor(), await currentRequestMeta());
    return { status: 'ACCEPTED' };
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'FORBIDDEN' };
    throw error;
  }
}
