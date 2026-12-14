import { GUARANTEE_MAX_CENTS, MAX_TICKETS_PER_ORDER, type CheckoutMethod } from '@/core/checkout/checkout-limits';
import { maxSelectableTickets, maxSelectableVouchers, type TicketPricing, type VoucherPricing } from '@/core/checkout/checkout-summary';
import { MoneyParseError, parseEurosToCents, type MoneyLocale } from '@/core/finance/money';
import type { PaymentTermsOffer, SellerKind } from '@/core/legal/payment-terms';
import { clearSponsorDraft } from './sponsor-draft';

/**
 * Lo que la familia va eligiendo en el checkout y cómo se convierte en la petición al servidor. Sin React, para probarlo aparte. Se guarda en
 * `sessionStorage` (solo esta pestaña) antes de ir a pagar: si el pago se rechaza, al volver no se pierde nada (QA-F10). **El NIF nunca se
 * guarda en el navegador**: si hace falta, se vuelve a pedir.
 */

export interface CheckoutOffer {
  orgSlug: string;
  initiativeId: number;
  title: string;
  /** Nombre de la entidad (`{entidad}` de las condiciones) y su titular legal (`{titular}`), que es quien recibe el dinero. */
  entityName: string;
  legalName: string;
  vertical: string;
  contentLang?: string;
  kind: 'DONATION' | 'TICKET' | 'VOUCHER';
  /** Por qué ya no se puede pagar, o `null` si se puede. */
  closedReason: 'achieved' | 'soldOut' | 'held' | 'ended' | 'paymentsClosed' | null;
  /** La campaña ya superó su meta y sigue abierta (Sprint 5.17b): lo que se aporte va a la reserva adicional del proyecto. */
  goalSurpassed: boolean;
  /** KORUM cubre la pasarela de esta campaña (decisión 174): de lo que vaya a la reserva adicional solo se descuenta la comisión. */
  gatewayCovered: boolean;
  /** Cierre de la iniciativa y de sus pagos (20 minutos antes, decisión 79), en ISO. */
  closesAtIso: string;
  paymentsCloseAtIso: string;
  donation: { presetsCents: number[]; defaultIdx: number } | null;
  ticket: { subtype: 'EVENT'; available: number; max: number; venue: string | null; pricing: TicketPricing } | null;
  /**
   * Venta de vales (Sprint 5.14b): quedan `available` (`null` sin tope) de `units` (tope u objetivo), válidos hasta `validUntilIso`. Con `noProduct`, la venta
   * está agotada y lo que se ofrece es la aportación «sin producto», medida en vales (decisión 64).
   */
  voucher: { capped: boolean; available: number | null; units: number; validUntilIso: string; noProduct: boolean; pricing: VoucherPricing } | null;
  /** Grupos del reto en el orden de la entidad; vacío si el reto está desactivado. */
  groups: Array<{ group: string; items: string[] }>;
  initialGroup: string | null;
  plaque: boolean;
  guarantee: { suggestedCents: number; choicesCents: number[] };
  /** La entidad puede emitir certificado fiscal (Ley 49/2002 verificada): solo entonces se ofrece el NIF. */
  certificate: boolean;
  provinces: Array<{ code: string; name: string }>;
  /** Email de la cuenta si hay sesión: entonces no se pide. */
  sessionEmail: string | null;
  /** Las condiciones que se aceptan con la casilla (Sprint 5.15), o `null` si no hay ninguna publicada: entonces no se puede pagar. */
  terms: PaymentTermsOffer | null;
  /** En entradas y vales, si quien vende es una empresa o una entidad sin ánimo de lucro; `null` en una donación. */
  seller: SellerKind | null;
  /** Datos de KORUM que cita la ventana de las condiciones (`platform.company`): sin ellos, la frase se dice sin el dato. */
  company: { legalName: string | null; privacyEmail: string | null };
}

export interface CheckoutDraft {
  /** Botón de importe elegido, o `null` si se escribe otro importe. */
  presetIdx: number | null;
  customAmount: string;
  quantity: number;
  groupName: string;
  /** El check de la aportación voluntaria: **desmarcado** al abrir (Regla 03 §3). */
  guaranteeOn: boolean;
  guaranteeCents: number;
  customGuarantee: string;
  email: string;
  wantsCertificate: boolean;
  fullName: string;
  provinceCode: string;
  method: CheckoutMethod;
}

/** Cuántas unidades se pueden elegir en este pago: entradas o vales (o su equivalente «sin producto»); 1 en una donación. */
export function maxQuantity(offer: CheckoutOffer): number {
  if (offer.voucher) return maxSelectableVouchers(offer.voucher.available, offer.voucher.noProduct);
  if (offer.ticket) return maxSelectableTickets(offer.ticket.available);
  return 1;
}

export function initialDraft(offer: CheckoutOffer): CheckoutDraft {
  const presets = offer.donation?.presetsCents ?? [];
  const defaultIdx = offer.donation && offer.donation.defaultIdx < presets.length ? offer.donation.defaultIdx : presets.length > 0 ? 0 : null;
  return {
    presetIdx: defaultIdx,
    customAmount: '',
    quantity: Math.min(1, maxQuantity(offer)),
    groupName: offer.initialGroup ?? '',
    guaranteeOn: false,
    guaranteeCents: offer.guarantee.suggestedCents,
    customGuarantee: '',
    email: '',
    wantsCertificate: false,
    fullName: '',
    provinceCode: '',
    method: 'BIZUM'
  };
}

const storageKey = (initiativeId: number) => `korum:checkout:${initiativeId}`;

/** Guarda el borrador para recuperarlo tras un pago rechazado. Si el navegador no deja (modo privado), simplemente no se guarda. */
export function saveDraft(initiativeId: number, draft: CheckoutDraft): void {
  try {
    window.sessionStorage.setItem(storageKey(initiativeId), JSON.stringify(draft));
  } catch {
    // Sin almacenamiento la compra sigue funcionando: solo se pierde la recuperación.
  }
}

/** Recupera el borrador comprobando cada campo: lo guardado podría ser de otra versión o estar manipulado. */
export function loadDraft(offer: CheckoutOffer, method: CheckoutMethod | null): CheckoutDraft | null {
  let raw: unknown;
  try {
    raw = JSON.parse(window.sessionStorage.getItem(storageKey(offer.initiativeId)) ?? 'null');
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const base = initialDraft(offer);
  const text = (key: string, max: number) => (typeof value[key] === 'string' ? (value[key] as string).slice(0, max) : '');
  const presets = offer.donation?.presetsCents.length ?? 0;
  const presetIdx = typeof value.presetIdx === 'number' && Number.isInteger(value.presetIdx) && value.presetIdx >= 0 && value.presetIdx < presets ? value.presetIdx : null;
  const quantity = typeof value.quantity === 'number' && Number.isInteger(value.quantity) ? value.quantity : base.quantity;
  const guaranteeCents = typeof value.guaranteeCents === 'number' && Number.isSafeInteger(value.guaranteeCents) ? value.guaranteeCents : base.guaranteeCents;
  const groupName = text('groupName', 80);
  const allGroups = offer.groups.flatMap((cluster) => cluster.items);
  const provinceCode = text('provinceCode', 2);
  return {
    presetIdx: presetIdx ?? (text('customAmount', 12) === '' ? base.presetIdx : null),
    customAmount: text('customAmount', 12),
    quantity: offer.ticket || offer.voucher ? Math.min(Math.max(1, quantity), Math.max(1, maxQuantity(offer))) : 1,
    groupName: allGroups.includes(groupName) ? groupName : base.groupName,
    guaranteeOn: value.guaranteeOn === true,
    guaranteeCents: Math.min(Math.max(0, guaranteeCents), GUARANTEE_MAX_CENTS),
    customGuarantee: text('customGuarantee', 8),
    email: offer.sessionEmail ? '' : text('email', 254),
    wantsCertificate: offer.certificate && value.wantsCertificate === true,
    fullName: text('fullName', 120),
    provinceCode: offer.provinces.some((province) => province.code === provinceCode) ? provinceCode : '',
    method: method ?? (value.method === 'CARD' ? 'CARD' : 'BIZUM')
  };
}

/** Lee un importe escrito a mano; `null` si no se entiende o es negativo. */
export function parseTypedCents(text: string, locale: MoneyLocale): number | null {
  if (text.trim() === '') return null;
  try {
    const cents = parseEurosToCents(text, locale);
    return cents >= 0 ? cents : null;
  } catch (error) {
    if (error instanceof MoneyParseError) return null;
    throw error;
  }
}

export function donationCents(offer: CheckoutOffer, draft: CheckoutDraft, locale: MoneyLocale): number | null {
  if (draft.presetIdx !== null) return offer.donation?.presetsCents[draft.presetIdx] ?? null;
  return parseTypedCents(draft.customAmount, locale);
}

/** La aportación voluntaria que se cobra: `0` mientras el check esté desmarcado. */
export function guaranteeCents(draft: CheckoutDraft): number {
  // Mismo tope que el resumen: lo que se envía es siempre lo que se ha enseñado.
  return draft.guaranteeOn ? Math.min(Math.max(0, draft.guaranteeCents), GUARANTEE_MAX_CENTS) : 0;
}

export const clampQuantity = (quantity: number, available: number, perOrder: number = MAX_TICKETS_PER_ORDER): number => Math.min(Math.max(1, quantity), Math.max(1, Math.min(perOrder, available)));

/**
 * La petición que se envía al servidor. Solo lo que elige la persona: precios y gastos los vuelve a calcular el servidor. `termsAccepted` es la casilla de las
 * condiciones (Sprint 5.15): con ella va la versión que se tenía delante; sin ella, nada (y el servidor no cobra). No se guarda en el borrador: al volver de un
 * pago rechazado se marca otra vez.
 */
export function buildCheckoutPayload(offer: CheckoutOffer, draft: CheckoutDraft, taxId: string, locale: MoneyLocale, method: CheckoutMethod, termsAccepted: boolean) {
  const common = {
    orgSlug: offer.orgSlug,
    initiativeId: offer.initiativeId,
    locale,
    method,
    groupName: offer.groups.length > 0 && draft.groupName !== '' ? draft.groupName : null,
    email: offer.sessionEmail ? null : draft.email.trim(),
    terms: termsAccepted && offer.terms ? { accepted: true as const, version: offer.terms.version, locale: offer.terms.locale } : null
  };
  if (offer.kind === 'TICKET') return { kind: 'TICKET' as const, ...common, quantity: draft.quantity };
  // Una compra de vales no se apunta a un curso (`reserveVouchers` no recibe grupo) ni lleva la aportación voluntaria a KORUM, como las entradas.
  if (offer.kind === 'VOUCHER') return { kind: 'VOUCHER' as const, ...common, groupName: null, quantity: draft.quantity, mode: offer.voucher?.noProduct ? ('NO_PRODUCT' as const) : ('VOUCHERS' as const) };
  const fiscal = offer.certificate && draft.wantsCertificate ? { taxId: taxId.trim(), fullName: draft.fullName.trim(), provinceCode: draft.provinceCode } : null;
  return { kind: 'DONATION' as const, ...common, amountCents: donationCents(offer, draft, locale) ?? 0, guaranteeCents: guaranteeCents(draft), fiscal, expectedGatewayCovered: offer.gatewayCovered };
}

/**
 * Lo que la vuelta de un pago rechazado lleva en la URL (`?importe=&aportacion=&cantidad=`), sacado de la aportación guardada: si al volver de
 * la app de Bizum el navegador abre otra pestaña, `sessionStorage` está vacío y aun así no se pierde lo elegido. Nunca lleva email ni NIF.
 */
export interface RetryHint {
  amountCents: number | null;
  guaranteeCents: number | null;
  quantity: number | null;
}

/** Importe en céntimos como se escribiría a mano en el campo (`1250` → `12,50` o `12.50`), sin pasar por coma flotante. */
function centsToInput(cents: number, locale: MoneyLocale): string {
  const fraction = cents % 100;
  const whole = String(Math.floor(cents / 100));
  return fraction === 0 ? whole : `${whole}${locale === 'en' ? '.' : ','}${String(fraction).padStart(2, '0')}`;
}

export function draftFromHint(offer: CheckoutOffer, hint: RetryHint, method: CheckoutMethod | null, locale: MoneyLocale): CheckoutDraft {
  const base = initialDraft(offer);
  const presets = offer.donation?.presetsCents ?? [];
  const amount = hint.amountCents !== null && Number.isSafeInteger(hint.amountCents) && hint.amountCents > 0 ? hint.amountCents : null;
  const matched = amount === null ? -1 : presets.indexOf(amount);
  const guarantee = hint.guaranteeCents !== null && Number.isSafeInteger(hint.guaranteeCents) ? Math.min(Math.max(0, hint.guaranteeCents), GUARANTEE_MAX_CENTS) : 0;
  return {
    ...base,
    presetIdx: amount === null ? base.presetIdx : matched >= 0 ? matched : null,
    customAmount: amount !== null && matched < 0 ? centsToInput(amount, locale) : '',
    quantity: (offer.ticket || offer.voucher) && hint.quantity !== null ? clampQuantity(hint.quantity, maxQuantity(offer), maxQuantity(offer)) : base.quantity,
    guaranteeOn: guarantee > 0,
    guaranteeCents: guarantee > 0 ? guarantee : base.guaranteeCents,
    method: method ?? base.method
  };
}

/** Borra el borrador guardado (pago confirmado), también el del comercio. Si el navegador no deja, no hay nada que borrar. */
export function clearDraft(initiativeId: number): void {
  clearSponsorDraft(initiativeId);
  try {
    window.sessionStorage.removeItem(storageKey(initiativeId));
  } catch {
    // Sin almacenamiento no se guardó nada.
  }
}
