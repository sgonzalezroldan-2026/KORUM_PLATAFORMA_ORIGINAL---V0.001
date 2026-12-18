import { z } from 'zod';

/**
 * Reglas puras de la medición del recorrido (Sprint 5.26, P19; decisión 263 del promotor). KORUM cuenta cuatro cosas de una iniciativa —visitas a la ficha, aperturas
 * del pago, pulsaciones de «Pagar» y pulsaciones de compartir— como **totales por día e iniciativa**: sin cookies, sin IP, sin identificador de persona ni de navegador y
 * sin nada guardado en el navegador. Que alguien pague, y todo lo económico, sale de la base de datos y no de estos contadores.
 */

/** Lo que el navegador avisa, en minúsculas y sin relación con los nombres de la base: `view` es una visita a la ficha, `open` el pago abierto, `pay` el botón de pagar y `share` compartir. */
export const CLIENT_EVENTS = ['view', 'open', 'pay', 'share'] as const;
export type ClientEvent = (typeof CLIENT_EVENTS)[number];

export const EVENT_OF_CLIENT = { view: 'INITIATIVE_VIEW', open: 'CHECKOUT_OPEN', pay: 'PAY_CLICK', share: 'SHARE_CLICK' } as const satisfies Record<ClientEvent, string>;
export type FunnelEventName = (typeof EVENT_OF_CLIENT)[ClientEvent];

/** Más de este tiempo entre abrir el pago y pulsar «Pagar» ya no es un pago en el mismo momento (alguien lo dejó abierto): cuenta en el último tramo. */
export const PAY_TIME_LIMITS_MS = [5_000, 10_000, 15_000, 30_000, 60_000] as const;
/** Tramos 1 a 6: hasta 5 s, 10 s, 15 s, 30 s, 60 s y más de 60 s. */
export const PAY_TIME_BUCKETS = [1, 2, 3, 4, 5, 6] as const;

/** Objetivos del piloto (EXPERIENCIA §9): conversión desde la apertura del pago ≥ 35 % y tiempo mediano hasta pagar ≤ 15 s. */
export const CONVERSION_TARGET_BPS = 3_500;
export const PAY_TIME_TARGET_BUCKET = 3;
/** Lo que supuso el caso de negocio para la aportación voluntaria: la medición lo sustituye por lo real (EXPERIENCIA §9). */
export const ASSUMED_ACTIVATION_BPS = 7_500;

/** El tramo de tiempo (1 a 6) de lo que tardó alguien en pulsar «Pagar» tras abrir el pago. Un tiempo que no es un número razonable cuenta en el último. */
export function payTimeBucket(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return PAY_TIME_BUCKETS.length;
  const index = PAY_TIME_LIMITS_MS.findIndex((limit) => elapsedMs <= limit);
  return index === -1 ? PAY_TIME_BUCKETS.length : index + 1;
}

/** Hasta cuántos segundos llega un tramo, o `null` en el último («más de 60 s»). */
export function bucketUpToSeconds(bucket: number): number | null {
  const limit = PAY_TIME_LIMITS_MS[bucket - 1];
  return limit === undefined ? null : limit / 1000;
}

/** El tramo en el que está la mediana de los tiempos contados, o `null` si no hay ninguno. Con un número par de pulsaciones se toma el tramo de la inferior de las dos centrales. */
export function medianBucket(countsByBucket: ReadonlyMap<number, number>): number | null {
  let total = 0;
  for (const bucket of PAY_TIME_BUCKETS) total += countsByBucket.get(bucket) ?? 0;
  if (total === 0) return null;
  const middle = Math.ceil(total / 2);
  let seen = 0;
  for (const bucket of PAY_TIME_BUCKETS) {
    seen += countsByBucket.get(bucket) ?? 0;
    if (seen >= middle) return bucket;
  }
  return PAY_TIME_BUCKETS.length;
}

/** Lo que el navegador envía a `/api/medicion`. `ms` solo vale en `pay` (tiempo desde que se abrió el pago); en lo demás se ignora. */
export const clientEventSchema = z.object({
  e: z.enum(CLIENT_EVENTS),
  i: z.number().int().min(1).max(999_999_999),
  // Un pago abierto toda la noche cuenta en el último tramo («más de 60 s»), no se pierde: el tiempo se recorta en vez de rechazar el aviso.
  ms: z.number().min(0).transform((value) => Math.min(value, 86_400_000)).optional()
});
export type ClientEventPayload = z.infer<typeof clientEventSchema>;

/** Hasta cuándo se considera que alguien acaba de pagar: la pregunta de después de pagar y el aviso de pago a la estadística valen solo entonces (pantalla y servidor). */
export const JUST_PAID_MS = 24 * 3_600_000;

/**
 * Lo que el navegador envía a `/api/medicion/hito` al pulsar «Compartir este logro» en la portada de una entidad (Sprint 5.27b, decisión 269): solo su `slug`, que ya es público. No dice
 * qué hito, ni quién, ni desde dónde.
 */
export const milestoneShareSchema = z.object({ o: z.string().min(1).max(64) }).strict();

/** Tamaño máximo del cuerpo que se acepta: el mensaje real mide menos de 60 bytes. */
export const MAX_EVENT_BODY_BYTES = 512;

/** Qué se guarda de un aviso: el evento y, solo en `pay`, su tramo de tiempo (0 en los demás). Un `pay` sin tiempo no se guarda: la base exige el tramo. */
export function storedEventOf(payload: ClientEventPayload): { event: FunnelEventName; bucket: number } | null {
  if (payload.e !== 'pay') return { event: EVENT_OF_CLIENT[payload.e], bucket: 0 };
  return payload.ms === undefined ? null : { event: 'PAY_CLICK', bucket: payTimeBucket(payload.ms) };
}

/** Navegadores automáticos y vistas previas de enlaces (WhatsApp, buscadores): no son familias y no se cuentan. */
const AUTOMATIC_CLIENT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|headless|lighthouse|pingdom|monitor/i;
export const isAutomaticClient = (userAgent: string | null | undefined): boolean => !userAgent || AUTOMATIC_CLIENT.test(userAgent);

/** Las cinco respuestas de la pregunta de después de pagar (decisión 264), en el orden en que se enseñan. */
export const SUPPORT_MOTIVES = ['INITIATIVE', 'CLOSE_TO_ME', 'ASKED', 'COURSE_CHALLENGE', 'SUPPORT_ENTITY'] as const;
export type SupportMotiveName = (typeof SUPPORT_MOTIVES)[number];
/** Las cuatro respuestas de «¿Cómo ha ido?» de la entidad (decisión 265), de mejor a peor. */
export const CAMPAIGN_RATINGS = ['VERY_GOOD', 'GOOD', 'OK', 'BAD'] as const;
export type CampaignRatingName = (typeof CAMPAIGN_RATINGS)[number];
