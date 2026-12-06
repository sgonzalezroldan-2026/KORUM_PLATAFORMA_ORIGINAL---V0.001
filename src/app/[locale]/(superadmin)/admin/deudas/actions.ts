'use server';

import { z } from 'zod';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { currentRequestMeta, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { BreachDebtError, imposeBreachDebt, type BreachDebtOutcome, type BreachDebtRejection } from '@/services/admin/entity-breach-debts.service';
import { adjustEntityDebt, DebtAdjustError, type DebtAdjustOutcome, type DebtAdjustRejection } from '@/services/admin/entity-debts-admin.service';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';

/**
 * Cambiar una deuda de una entidad con KORUM (Sprint 5.20c, decisiones 193 y 194): rebajarla, dejar de reclamarla porque no se paga, ampliar su plazo o levantar
 * su bloqueo de publicar. Pide el Super-Admin verificado (TOTP de hace menos de 10 minutos); quien actúa sale de la sesión. La respuesta no cuenta más de lo
 * necesario: hecho, volver a pasar el segundo factor o qué está mal.
 */

export type DebtAdjustActionResult =
  | { status: 'DONE'; outcome: DebtAdjustOutcome }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: DebtAdjustRejection; fields: string[] };

const input = z.object({ debtId: z.number().int().positive().max(2_147_483_647), adjustment: z.unknown() }).strict();

export async function adjustEntityDebtAction(payload: unknown): Promise<DebtAdjustActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('debt.adjust');
    const parsed = input.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const db = getPrisma();
    // El NIF emisor se lee antes de abrir la transacción (necesita otra conexión): rebajar un cargo con factura emite su rectificativa en la misma operación.
    const invoicing = await loadInvoicingContext(db);
    const outcome = await adjustEntityDebt(db, actor, parsed.data.debtId, parsed.data.adjustment, new Date(), await currentRequestMeta(), { invoicing });
    return { status: 'DONE', outcome };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof DebtAdjustError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}

export type BreachDebtActionResult =
  | { status: 'DONE'; outcome: BreachDebtOutcome }
  | { status: 'REAUTH_REQUIRED' | 'INVALID_INPUT' }
  | { status: 'REJECTED'; reason: BreachDebtRejection; fields: string[] };

const breachInput = z.object({ organizationId: z.string().min(1).max(64), debt: z.unknown() }).strict();

/**
 * Poner a una entidad una deuda por incumplimiento desde su ficha 360º (Sprint 5.20c3, decisiones 196 y 213): la comisión que correspondía (con su factura) o una
 * penalización, con un motivo de la lista y su explicación. Pide el Super-Admin verificado; quien actúa sale de la sesión. La entidad sale de la ficha, y la
 * iniciativa se comprueba en el servidor contra ella.
 */
export async function imposeBreachDebtAction(payload: unknown): Promise<BreachDebtActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('debt.breach');
    const parsed = breachInput.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_INPUT' };
    const db = getPrisma();
    // El NIF emisor se lee antes de abrir la transacción (necesita otra conexión): la comisión que correspondía sale con su factura en la misma operación.
    const invoicing = await loadInvoicingContext(db);
    const outcome = await imposeBreachDebt(db, actor, parsed.data.organizationId, parsed.data.debt, new Date(), await currentRequestMeta(), { invoicing });
    return { status: 'DONE', outcome };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    if (error instanceof BreachDebtError) return { status: 'REJECTED', reason: error.reason, fields: error.fields };
    throw error;
  }
}
