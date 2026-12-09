/**
 * Aviso de un cambio de tarifas a las entidades (Sprint 5.18, decisión 87). El cambio vale al momento para lo que se publique desde entonces; lo publicado
 * conserva lo que aceptó. Sale un email informativo a quienes firman en las entidades a las que afecta (decisión del promotor al abrir el sprint) y la fecha
 * queda en `tariffsChangedAt` (la página de precios dice desde cuándo valen; el Estudio avisa a un borrador guardado antes). Funciones puras.
 *
 * - **Qué cuenta como tarifa:** lo que cambia lo que cobra KORUM a la entidad o a sus comercios, o lo que la entidad tiene sin comisión. No cuentan la
 *   aportación voluntaria (la deciden las familias), la gestión de Mi Hucha (tiene su propio aviso de 30 días, decisión 87) ni los plazos.
 * - **A quién afecta:** la pasarela, los límites y el modo de los tramos y los meses de validez del exento se leen de las reglas globales en todas las entidades;
 *   el resto es una copia que solo tienen igual a la global las entidades sin tarifa propia.
 * - **Coste por devolución (Sprint 5.20c2b, decisión 208):** desde que la entidad paga las devoluciones que provoca (Sprint 5.20b2), también es una tarifa. Se lee
 *   de las reglas globales salvo en las entidades con uno propio (decisión 187), que no reciben su cambio global.
 * - **Comisión por contracargo (Sprint 5.20c3d, decisión 231):** desde que un contracargo perdido se reclama a la entidad con la comisión de PAYCOMET y su IVA
 *   (decisión 225), también es una tarifa, solo global.
 */

export const TARIFF_NOTICE_KEYS = [
  'bracketMode',
  't1MaxCents',
  't2MaxCents',
  't1Bps',
  't2Bps',
  't3Bps',
  'maintActive',
  'maintPerInitCents',
  'maintAnnualCapCents',
  'gatewayPctBps',
  'gatewayFixedCents',
  'ticketFeeFixedCents',
  'ticketFeeBps',
  'voucherFeeFixedCents',
  'voucherFeeBps',
  'sponsorFeeBps',
  'sponsorDonationFeeBps',
  'exemptLimitCents',
  'exemptionValidityMonths',
  'exemptCapPerCampaignCents',
  'exemptCapPerCampaignBps',
  'refundFeeCents',
  'chargebackFeeCents'
] as const;
export type TariffNoticeKey = (typeof TARIFF_NOTICE_KEYS)[number];

/** Las que se leen de las reglas globales en todas las entidades, también en las de tarifa propia. */
export const GLOBAL_ONLY_NOTICE_KEYS: ReadonlySet<TariffNoticeKey> = new Set<TariffNoticeKey>(['bracketMode', 't1MaxCents', 't2MaxCents', 'gatewayPctBps', 'gatewayFixedCents', 'exemptionValidityMonths', 'refundFeeCents', 'chargebackFeeCents']);

export type TariffNoticeFormat = 'cents' | 'bps' | 'bool' | 'mode' | 'months';

export const TARIFF_NOTICE_FORMAT: Record<TariffNoticeKey, TariffNoticeFormat> = {
  bracketMode: 'mode',
  t1MaxCents: 'cents',
  t2MaxCents: 'cents',
  t1Bps: 'bps',
  t2Bps: 'bps',
  t3Bps: 'bps',
  maintActive: 'bool',
  maintPerInitCents: 'cents',
  maintAnnualCapCents: 'cents',
  gatewayPctBps: 'bps',
  gatewayFixedCents: 'cents',
  ticketFeeFixedCents: 'cents',
  ticketFeeBps: 'bps',
  voucherFeeFixedCents: 'cents',
  voucherFeeBps: 'bps',
  sponsorFeeBps: 'bps',
  sponsorDonationFeeBps: 'bps',
  exemptLimitCents: 'cents',
  exemptionValidityMonths: 'months',
  exemptCapPerCampaignCents: 'cents',
  exemptCapPerCampaignBps: 'bps',
  refundFeeCents: 'cents',
  chargebackFeeCents: 'cents'
};

export type TariffNoticeValue = number | boolean | string;

export interface TariffNoticeChange {
  key: TariffNoticeKey;
  from: TariffNoticeValue;
  to: TariffNoticeValue;
}

const isNoticeValue = (value: unknown): value is TariffNoticeValue => typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string';

/** Lo que cambia de las tarifas que se avisan, en el orden de la lista. Solo compara las claves que traen los dos lados. */
export function tariffNoticeChanges(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>, keys: readonly TariffNoticeKey[] = TARIFF_NOTICE_KEYS): TariffNoticeChange[] {
  const changes: TariffNoticeChange[] = [];
  for (const key of keys) {
    const from = before[key];
    const to = after[key];
    if (isNoticeValue(from) && isNoticeValue(to) && from !== to) changes.push({ key, from, to });
  }
  return changes;
}

/** Lo que de un cambio global llega a una entidad con tarifa propia: solo lo que se lee de las reglas globales. */
export const globalOnlyChanges = (changes: readonly TariffNoticeChange[]): TariffNoticeChange[] => changes.filter((change) => GLOBAL_ONLY_NOTICE_KEYS.has(change.key));
