import { z } from 'zod';
import type { SponsorMode } from './sponsorship-rules';

/**
 * Reglas de los dos modos de los comercios (Sprint 5.16a, decisión 23). Funciones puras: el servicio comprueba la sesión y escribe.
 *
 * - **Donación** (por defecto): el comercio dona; su dinero entra y suma al momento, sin moderación, sin categoría ni renovación.
 * - **Publicidad**: solo si la entidad declara, bajo su responsabilidad, que puede facturar con IVA. El comercio paga además el IVA de la entidad sobre
 *   el nivel; la entidad lo modera y le da distintivo, categoría y cartel. Un pago nuevo de un comercio ya admitido es una **ampliación** (decisión 25).
 *
 * Un cambio de modo solo afecta a los pagos nuevos (cada patrocinio guarda su modo). Al volver a donación, los comercios en publicidad conservan su
 * distintivo hasta su fecha, sin renovación ni ampliaciones (decisión del promotor del 2026-11-27).
 */

export const SPONSOR_MODES = ['DONATION', 'ADVERTISING'] as const satisfies readonly SponsorMode[];

export const sponsorModeSchema = z
  .object({
    mode: z.enum(SPONSOR_MODES),
    /** La casilla de la declaración: «Nuestra entidad puede emitir facturas con IVA y lo hará a cada comercio». Obligatoria para la publicidad. */
    declaresVatInvoicing: z.boolean()
  })
  .strict();

export type SponsorModeRejection = 'INVALID_INPUT' | 'DECLARATION_REQUIRED' | 'UNCHANGED' | 'FOR_PROFIT_SCHOOL';

export class SponsorModeError extends Error {
  readonly reason: SponsorModeRejection;

  constructor(reason: SponsorModeRejection) {
    super(`No se puede cambiar el modo de los comercios: ${reason}.`);
    this.name = 'SponsorModeError';
    this.reason = reason;
  }
}

/** Comprueba la petición: la publicidad exige la declaración y no se «cambia» al modo en el que ya se está. */
/** Un colegio con ánimo de lucro (`forProfitSchool`) solo recibe comercios en publicidad: no vuelve a donación (Sprint 5.22b, decisión 243). */
export function validateModeChange(current: SponsorMode, raw: unknown, forProfitSchool = false): { mode: SponsorMode } {
  const parsed = sponsorModeSchema.safeParse(raw);
  if (!parsed.success) throw new SponsorModeError('INVALID_INPUT');
  const { mode, declaresVatInvoicing } = parsed.data;
  if (mode === current) throw new SponsorModeError('UNCHANGED');
  if (mode === 'DONATION' && forProfitSchool) throw new SponsorModeError('FOR_PROFIT_SCHOOL');
  if (mode === 'ADVERTISING' && !declaresVatInvoicing) throw new SponsorModeError('DECLARATION_REQUIRED');
  return { mode };
}

/**
 * Comercio que puede renovar o recibir avisos de renovación: un año de publicidad (no una ampliación) de una entidad que sigue en publicidad. Un comercio
 * que dona no renueva (decisión 23) y, si la entidad vuelve a donación, los distintivos vigentes terminan en su fecha.
 */
export const RENEWABLE_SPONSOR_WHERE = { mode: 'ADVERTISING', amplifiesId: null } as const;
export const RENEWABLE_ORGANIZATION_WHERE = { sponsorMode: 'ADVERTISING' } as const;
/**
 * Una renovación pagada que cuenta (Sprint 5.16c): cobrada y no devuelta. Una devuelta (la pagada dos veces que el comercio recuperó, o un contracargo) deja al año
 * anterior como estaba: se le puede volver a renovar.
 */
export const PAID_RENEWAL_WHERE = { paidAt: { not: null }, status: { not: 'REFUNDED' } } as const;
/** A quién se le pueden enviar emails de renovación (avisos, enlaces e invitaciones): además, que no se haya dado de baja (Sprint 5.16c, decisión 122). */
export const RENEWAL_EMAILS_WHERE = { ...RENEWABLE_SPONSOR_WHERE, renewalOptOutAt: null } as const;

/**
 * Lo que de verdad es su **nivel** dentro de lo que un comercio tiene en el Fondo de actividades. El Fondo de un comercio puede guardar su bolsa vencida y
 * el IVA de la entidad (Sprint 5.16a); al liquidarse el Fondo sale primero el IVA (es dinero de la entidad desde el primer día), así que el nivel es lo
 * último en salir: el nivel que queda es `min(saldo, nivel que entró)`.
 */
export function fundLevelCents(fundBalanceCents: number, levelDepositedCents: number): number {
  return Math.max(0, Math.min(fundBalanceCents, levelDepositedCents));
}

export interface EntityVatPlacement {
  /** Aún en la cuenta de espera: la entidad no lo había admitido. */
  fromHoldCents: number;
  /** Ya en el Fondo de actividades de la entidad, sin liquidar. */
  fromFundCents: number;
  /** Ya liquidado a la entidad: salió de Paycomet y, si hay que devolverlo, lo asume KORUM. */
  goneCents: number;
}

/**
 * Dónde está hoy el IVA de la entidad de un cobro que se deshace (devolución o contracargo): primero en la espera, después en el Fondo (lo que no es su
 * nivel) y el resto ya salió. Siempre `fromHold + fromFund + gone === vatCents`.
 */
export function placeEntityVat(input: { vatCents: number; holdCents: number; fundBalanceCents: number; fundLevelDepositedCents: number }): EntityVatPlacement {
  const vatCents = Math.max(0, input.vatCents);
  const fromHoldCents = Math.min(vatCents, Math.max(0, input.holdCents));
  const vatInFund = Math.max(0, input.fundBalanceCents) - fundLevelCents(input.fundBalanceCents, input.fundLevelDepositedCents);
  const fromFundCents = Math.min(vatCents - fromHoldCents, vatInFund);
  return { fromHoldCents, fromFundCents, goneCents: vatCents - fromHoldCents - fromFundCents };
}
