import { z } from 'zod';
import { madridIsoDate, startOfDayInMadrid } from '@/core/studio/studio-draft';
import { assertSafeCents } from './money';
import { explanationSchema } from './chargeback-review-rules';
import { addCalendarDays, type RectifiableLine } from './entity-debt-rules';
import type { JournalLine } from './ledger-accounts';

/**
 * Volver a revisar un contracargo ya cerrado que se reclamó a la entidad (Sprint 5.20c3c, N35; condiciones para entidades §7.4). La entidad lo pide por el buzón
 * prioritario citando la referencia del caso y el Super-Admin lo decide una sola vez, sin reabrir el caso:
 *
 * - **Se mantiene** (`UPHELD`): la reclamación sigue como estaba. No se mueve dinero.
 * - **A favor de la entidad** (`IN_FAVOR`, opción A del promotor, 2026-12-08): se perdona lo que quedaba de la deuda y se le devuelve todo lo que ya había pagado
 *   de ella (lo que le descontaron sus liquidaciones y lo que pagó desde el panel, sin lo que su banco le devolvió). **La devolución es siempre una transferencia
 *   de KORUM a la cuenta verificada de la entidad** (ajuste del promotor, 2026-12-08), nunca a la tarjeta de un pago: la consola la tiene a la vista hasta que el
 *   Super-Admin la marca hecha con su segundo factor y la referencia de la transferencia. Si antes el banco de la entidad le devuelve un pago de esa deuda, lo
 *   que queda por transferir baja en lo mismo, porque ese dinero ya le vuelve por el banco.
 *
 * Todo lo que se perdona o se devuelve lo pierde KORUM, como lo que asume al cerrar un caso (`CHARGEBACK_LOSSES`): KORUM se quedó sin el dinero del contracargo
 * y la revisión dice que la entidad no tuvo la culpa. **Desde el Sprint 5.20c3d** (decisión 225), la parte de la tasa de PAYCOMET reclamada que quede sin
 * rectificar deja de ser ingreso de KORUM, con su cuota (`CHARGEBACK_FEES_RECOVERED`, `TAX_PAYABLE_VAT`) y su rectificativa; solo el resto es pérdida.
 *
 * **Plazos (decisiones 226 y 227):** la entidad la pide por el buzón prioritario, citando la referencia del caso, en los 15 días naturales desde el cierre (la
 * revisión se liga a ese mensaje y la base lo comprueba); a favor, KORUM transfiere lo ya pagado en 5 a 10 días hábiles.
 */

/** Plazo para que la entidad envíe lo que acredita el pago (decisión 226): 5 días naturales desde que se abre el caso, en el día de España. */
export const CHARGEBACK_EVIDENCE_DAYS = 5;
export const evidenceDueDate = (openedAt: Date): string => addCalendarDays(madridIsoDate(openedAt), CHARGEBACK_EVIDENCE_DAYS);

/** Días naturales que tiene la entidad para pedir la revisión desde el aviso del resultado (decisión 226). */
export const REVIEW_REQUEST_DAYS = 15;
/** El último día para pedirla (en España), en ISO: el del cierre más 15. */
export const reviewRequestDeadline = (resolvedAt: Date): string => addCalendarDays(madridIsoDate(resolvedAt), REVIEW_REQUEST_DAYS);

/**
 * ¿Un mensaje de la entidad llegó a tiempo para pedir la revisión? Desde el cierre hasta que acaba en España el último día: antes de que empiece el siguiente,
 * segundos incluidos, como la base (que compara con el comienzo del día 16).
 */
export function requestInTime(resolvedAt: Date, sentAt: Date): boolean {
  const end = reviewRequestWindowEnd(resolvedAt);
  return end !== null && sentAt.getTime() >= resolvedAt.getTime() && sentAt.getTime() < end.getTime();
}

/** Cuándo deja de valer un mensaje para pedir la revisión: al empezar en España el día siguiente al último (excluido). */
export const reviewRequestWindowEnd = (resolvedAt: Date): Date | null => startOfDayInMadrid(addCalendarDays(reviewRequestDeadline(resolvedAt), 1));

/** ¿Un texto cita la referencia del caso («CB-12», no «CB-123» ni «XCB-12»)? La base aplica la misma expresión. */
export function citesCase(text: string, caseId: number): boolean {
  return new RegExp(`(?:^|[^0-9A-Za-z])CB-${caseId}(?![0-9])`, 'i').test(text);
}

/** Días hábiles para la transferencia tras una revisión a favor (decisión 227): de 5 a 10. La alerta pasa a crítica cuando quedan 2 o menos. */
export const REVIEW_RETURN_MAX_BUSINESS_DAYS = 10;
export const REVIEW_RETURN_CRITICAL_BUSINESS_DAYS = 2;

/** Día de la semana de una fecha ISO (0 domingo, 6 sábado). */
const weekdayOf = (isoDate: string): number => new Date(`${isoDate}T12:00:00Z`).getUTCDay();
const isBusinessDay = (isoDate: string): boolean => weekdayOf(isoDate) !== 0 && weekdayOf(isoDate) !== 6;

/**
 * Suma días hábiles a una fecha ISO: de lunes a viernes. Los festivos no se descuentan (una lista fija se queda vieja y no sabe de los locales), así que el plazo
 * nunca sale más tarde que el real: como mucho, algún día antes.
 */
export function addBusinessDays(isoDate: string, days: number): string {
  let current = isoDate;
  let left = days;
  while (left > 0) {
    current = addCalendarDays(current, 1);
    if (isBusinessDay(current)) left -= 1;
  }
  return current;
}

/** Días hábiles que quedan desde `fromIso` (sin contarlo) hasta `toIso` (contándolo); 0 si ya llegó o pasó. */
export function businessDaysLeft(fromIso: string, toIso: string): number {
  let count = 0;
  let current = fromIso;
  while (current < toIso) {
    current = addCalendarDays(current, 1);
    if (isBusinessDay(current)) count += 1;
  }
  return count;
}

/** El último día (en España) para hacer la transferencia de una revisión a favor: 10 días hábiles desde la revisión. */
export const reviewReturnDueDate = (reviewedAt: Date): string => addBusinessDays(madridIsoDate(reviewedAt), REVIEW_RETURN_MAX_BUSINESS_DAYS);

/** Cómo de urgente es hoy la transferencia pendiente: crítica cuando quedan 2 días hábiles o menos (o ya venció). */
export function reviewReturnSeverity(reviewedAt: Date, now: Date): 'WARNING' | 'CRITICAL' {
  return businessDaysLeft(madridIsoDate(now), reviewReturnDueDate(reviewedAt)) <= REVIEW_RETURN_CRITICAL_BUSINESS_DAYS ? 'CRITICAL' : 'WARNING';
}

export const CHARGEBACK_REVIEW_OUTCOMES = ['UPHELD', 'IN_FAVOR'] as const;
export type ChargebackReviewOutcomeKey = (typeof CHARGEBACK_REVIEW_OUTCOMES)[number];

/**
 * Lo que manda la consola al revisar un caso: el resultado, la explicación que recibe la entidad (sin datos personales) y el mensaje del buzón prioritario con el
 * que la entidad la pidió (decisión 226).
 */
export const chargebackReviewSchema = z.object({ outcome: z.enum(CHARGEBACK_REVIEW_OUTCOMES), explanation: explanationSchema, requestTicketId: z.number().int().positive().max(2_147_483_647) }).strict();
export type ChargebackReviewDecision = z.infer<typeof chargebackReviewSchema>;

/** La referencia de la transferencia de KORUM tal como sale en el banco: letras, números y signos sencillos, sin datos personales ni enlaces. */
export const REVIEW_RETURN_REFERENCE_MAX = 64;
export const REVIEW_RETURN_REFERENCE_PATTERN = /^[\p{L}\p{N} ._#-]+$/u;
/** Algo con forma de dirección web (`bit.ly`, `pago-korum.es`): un programa de correo lo convierte solo en un enlace. `REF.123` o `S.L.` no lo son. */
const WEB_ADDRESS_LIKE = /\p{L}[\p{L}\p{N}-]*\.\p{L}{2,}/u;
/**
 * Datos personales que la entidad no debe recibir en la referencia: un IBAN (el país, sus dos cifras de control y al menos 10 cifras más) y un móvil de España.
 * No se usa la regla general de 9 cifras de las notas (`noteHasPersonalData`): una referencia bancaria es casi siempre una serie de números (`TRF-2026-12-0042`).
 */
// Con cualquiera de los signos que admite la referencia como separador, uno o varios seguidos (espacio, punto, guion bajo, almohadilla o guion): `ES91.2100…`,
// `ES 91 2100…`, `IBANES91…`, `612 - 345 - 678` o el móvil con el prefijo 34 o 0034 también.
const SEPARATORS = '[ ._#-]*';
const REFERENCE_PERSONAL_DATA = [
  new RegExp(`(?<![\\p{L}\\p{N}])(?:IBAN${SEPARATORS})?[A-Z]{2}${SEPARATORS}\\d{2}(?:${SEPARATORS}\\d){10,}`, 'iu'),
  new RegExp(`(?:^|\\D)(?:0{0,2}34${SEPARATORS})?[67](?:${SEPARATORS}\\d){8}(?!\\d)`)
];
/** Un DNI o NIE (7 u 8 cifras y su letra, con X, Y o Z delante en el NIE): solo si la letra es la de control, para no rechazar `TRF 20261209 B`. */
const ID_DOCUMENT_LIKE = /(?<![\p{L}\p{N}])([XYZ]?)[ ._#-]?(\d{7,8})[ ._#-]?([A-Z])(?![\p{L}\p{N}])/giu;
const ID_CONTROL_LETTERS = 'TRWAGMYFPDXBNJZSQVHLCKE';
/** Los signos entre dos cifras, para leer también el DNI impreso con puntos (`12.345.678-Z`). */
const BETWEEN_DIGITS = /(?<=\d)[ ._#-]+(?=\d)/g;

function hasIdDocument(value: string): boolean {
  for (const text of [value, value.replace(BETWEEN_DIGITS, '')]) {
    for (const [, prefix = '', digits = '', letter = ''] of text.matchAll(ID_DOCUMENT_LIKE)) {
      // En el NIE, la X, la Y o la Z cuentan como 0, 1 o 2 delante de las cifras.
      const number = Number(`${prefix ? 'XYZ'.indexOf(prefix.toUpperCase()) : ''}${digits}`);
      if (ID_CONTROL_LETTERS[number % 23] === letter.toUpperCase()) return true;
    }
  }
  return false;
}

/** La misma comprobación en la consola y en el servidor: longitud, signos admitidos, que no parezca una dirección web y que no lleve datos personales. */
export function isValidReviewReturnReference(raw: string): boolean {
  const value = raw.trim();
  return (
    value.length > 0 &&
    value.length <= REVIEW_RETURN_REFERENCE_MAX &&
    REVIEW_RETURN_REFERENCE_PATTERN.test(value) &&
    !WEB_ADDRESS_LIKE.test(value) &&
    !REFERENCE_PERSONAL_DATA.some((pattern) => pattern.test(value)) &&
    !hasIdDocument(value)
  );
}

const referenceSchema = z
  .string()
  .trim()
  .refine(isValidReviewReturnReference, { message: 'La referencia solo lleva letras, números y signos sencillos, sin datos personales y sin dirección web.' });

/**
 * Lo que manda la consola al marcar hecha la transferencia: su referencia y lo que quedaba por devolver cuando el Super-Admin la hizo (si el banco de la entidad
 * le ha devuelto algo mientras tanto, ya no coincide y se le pide volver a mirarlo).
 */
export const reviewReturnSchema = z.object({ reference: referenceSchema, expectedPendingCents: z.number().int().positive().max(2_147_483_647) }).strict();
export type ReviewReturnInput = z.infer<typeof reviewReturnSchema>;

/** Movimientos de la deuda del caso que cuentan para saber lo que la entidad ya pagó de ella. */
export interface ReviewDebtMovement {
  kind: 'PAYOUT_COLLECTION' | 'PANEL_PAYMENT' | 'PANEL_PAYMENT_REVERSED' | 'FORGIVEN' | 'WRITTEN_OFF';
  amountCents: number;
}

/**
 * Lo que mueve una revisión a favor de la entidad: lo que se perdona (lo que quedaba por pagar) y lo que se le devuelve (lo que ya pagó: lo descontado de sus
 * liquidaciones y lo pagado desde el panel, menos lo que su banco le devolvió). Lo que KORUM ya había dejado de reclamar o había perdonado no se toca: nunca lo
 * pagó. Comprueba que las cifras cuadran con la deuda: lo pagado, lo perdonado antes y lo que queda suman su importe.
 */
export function inFavorFigures(debt: { originalCents: number; outstandingCents: number }, movements: readonly ReviewDebtMovement[]): { forgivenCents: number; returnCents: number } {
  assertSafeCents(debt.originalCents, 'importe de la deuda');
  assertSafeCents(debt.outstandingCents, 'lo que queda de la deuda');
  let paid = 0;
  let adjusted = 0;
  for (const movement of movements) {
    assertSafeCents(movement.amountCents, 'movimiento de la deuda');
    if (movement.kind === 'PANEL_PAYMENT_REVERSED') paid -= movement.amountCents;
    else if (movement.kind === 'FORGIVEN' || movement.kind === 'WRITTEN_OFF') adjusted += movement.amountCents;
    else paid += movement.amountCents;
  }
  if (paid < 0 || debt.outstandingCents < 0 || paid + adjusted + debt.outstandingCents !== debt.originalCents) {
    throw new RangeError(`Los movimientos de la deuda no cuadran con su importe (${paid} + ${adjusted} + ${debt.outstandingCents} ≠ ${debt.originalCents}).`);
  }
  return { forgivenCents: debt.outstandingCents, returnCents: paid };
}

/**
 * Asiento de la revisión a favor de la entidad (`CHARGEBACK_REVIEW`): lo perdonado sale de lo que se le reclamaba (`ORG_CLAIMS_RECEIVABLE`) y lo que devuelve
 * queda debido a la entidad hasta la transferencia (`ORG_REVIEW_RETURNS_PAYABLE`). Al debe, **toda** la tasa de PAYCOMET reclamada que quedaba sin rectificar
 * (`feeReversed`, decisión 225: deja de ser ingreso, con su cuota, como su rectificativa) y el resto, pérdida de KORUM (`CHARGEBACK_LOSSES`). Si la tasa pasa de
 * lo que mueve la revisión (porque KORUM ya dejó de reclamar parte de la deuda y lo llevó a pérdida), la diferencia sale de la pérdida (`CHARGEBACK_LOSSES` al
 * haber): esa parte ya no era pérdida, sino una tasa que la entidad no debía. Puede no mover nada más que la tasa.
 */
export function chargebackReviewLines(input: { organizationId: string; forgivenCents: number; returnCents: number; feeReversed?: readonly RectifiableLine[] }): JournalLine[] {
  assertSafeCents(input.forgivenCents, 'lo perdonado en la revisión');
  assertSafeCents(input.returnCents, 'lo devuelto en la revisión');
  const { organizationId } = input;
  const feeReversed = input.feeReversed ?? [];
  const feeCents = feeReversed.reduce((sum, line) => sum + line.totalAmountCents, 0);
  if (input.forgivenCents < 0 || input.returnCents < 0 || input.forgivenCents + input.returnCents + feeCents <= 0) throw new RangeError('Una revisión a favor sin nada que perdonar, devolver ni rectificar no lleva asiento.');
  const lossCents = input.forgivenCents + input.returnCents - feeCents;
  const lines: JournalLine[] = [];
  for (const line of feeReversed) {
    if (line.kind !== 'CHARGEBACK_FEE' || line.baseAmountCents + line.taxAmountCents !== line.totalAmountCents) throw new RangeError('Solo se deshace la tasa de PAYCOMET del caso, con su base y su cuota.');
    if (line.baseAmountCents > 0) lines.push({ account: 'CHARGEBACK_FEES_RECOVERED', direction: 'DEBIT', amountCents: line.baseAmountCents, organizationId });
    if (line.taxAmountCents > 0) lines.push({ account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: line.taxAmountCents, organizationId });
  }
  if (lossCents > 0) lines.push({ account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: lossCents, organizationId });
  if (lossCents < 0) lines.push({ account: 'CHARGEBACK_LOSSES', direction: 'CREDIT', amountCents: -lossCents, organizationId });
  if (input.forgivenCents > 0) lines.push({ account: 'ORG_CLAIMS_RECEIVABLE', direction: 'CREDIT', amountCents: input.forgivenCents, organizationId });
  if (input.returnCents > 0) lines.push({ account: 'ORG_REVIEW_RETURNS_PAYABLE', direction: 'CREDIT', amountCents: input.returnCents, organizationId });
  return lines;
}

/**
 * Asiento de la transferencia de KORUM a la entidad (`CHARGEBACK_REVIEW_RETURN`). Sale de los fondos de KORUM, que el libro lleva en `PSP_CLEARING` como los
 * demás costes que paga KORUM (las tasas de PAYCOMET, el coste por devolución).
 */
export function reviewReturnLines(organizationId: string, amountCents: number): JournalLine[] {
  assertSafeCents(amountCents, 'transferencia de la revisión');
  if (amountCents <= 0) throw new RangeError('La transferencia de una revisión tiene que ser mayor que cero.');
  return [
    { account: 'ORG_REVIEW_RETURNS_PAYABLE', direction: 'DEBIT', amountCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents, organizationId }
  ];
}

/** Lo que queda por transferir de una revisión: lo que se le debía menos lo que su banco ya le devolvió. 0 si ya se transfirió. */
export const reviewPendingCents = (review: { returnCents: number; returnOffsetCents: number; returnedAt: Date | null }): number =>
  review.returnedAt !== null ? 0 : Math.max(0, review.returnCents - review.returnOffsetCents);

/**
 * El contracargo de un pago de deuda cuando esa deuda ya se revisó a favor de la entidad y KORUM aún no le ha transferido lo que pagó: lo que el banco le
 * devuelve de esa deuda (`reversedCents`) baja primero lo que queda por transferir; solo el resto vuelve a la deuda (la entidad lo recuperaría dos veces).
 */
export function offsetAgainstReview(reversedCents: number, pendingCents: number): { offsetCents: number; revivedCents: number } {
  assertSafeCents(reversedCents, 'lo que devuelve el banco');
  assertSafeCents(pendingCents, 'lo que queda por transferir');
  const offsetCents = Math.max(0, Math.min(reversedCents, pendingCents));
  return { offsetCents, revivedCents: reversedCents - offsetCents };
}

/** Clave de la alerta de la transferencia pendiente de una revisión. */
export const reviewReturnAlertKey = (reviewId: number): string => `CHARGEBACK_REVIEW_RETURN_PENDING:review:${reviewId}`;
