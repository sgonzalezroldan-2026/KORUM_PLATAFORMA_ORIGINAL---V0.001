/**
 * Campos secretos de cada plantilla de email (Sprint 5.11a, P18): enlaces y códigos de un solo uso, firmas de enlaces y textos de terceros que no deben
 * quedarse en la bandeja de salida. Mientras el mensaje espera se guardan **cifrados** (`outbox-secret-seal.ts`, desde el cliente de la base) y, al enviarlo,
 * cancelarlo o fallar, se borran (`scrubSecrets`).
 *
 * Es una lista aparte del catálogo de plantillas porque la lee el cliente de la base de datos, que no debe cargar las plantillas (React y sus textos). Cada
 * definición del catálogo repite su `secretFields`: `tests/unit/outbox-secret-seal.spec.ts` comprueba que las dos listas coinciden plantilla a plantilla.
 */
export const OUTBOX_SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  // Acceso: enlace mágico, código, invitación.
  'auth.magicLink': ['url'],
  'auth.otp': ['code'],
  'auth.invitation': ['url'],
  // Cambio del email de una cuenta: el código al email nuevo y el enlace para deshacerlo al antiguo.
  'account.emailChangeCode': ['code'],
  'account.emailChanged': ['revertUrl'],
  // Segunda firma: enlace y código de un solo uso.
  'doubleCheck.pending': ['token', 'otp'],
  // Enlaces personales de quien compró o donó.
  'event.rescheduledBuyer': ['refundToken'],
  'initiative.resizePoll': ['voteToken'],
  // Comercios: firmas de sus enlaces y de sus renovaciones.
  'sponsor.welcome': ['sig'],
  'sponsor.rejected': ['sig'],
  'sponsor.renewed': ['sig', 'refundToken'],
  'sponsor.renewalNotice': ['token', 'optOutToken'],
  'sponsor.renewalLink': ['token', 'optOutToken'],
  'sponsor.renewalInvite': ['token', 'optOutToken'],
  'sponsor.donationThanks': ['sig'],
  'sponsor.amplified': ['sig'],
  'sponsor.entityInvoice': ['sig'],
  // Contacto de un tercero y texto libre del equipo de KORUM.
  'sponsor.donationReceived': ['business', 'contactPerson', 'email', 'phone'],
  'platform.message': ['subject', 'message']
};

export function outboxSecretFieldsOf(templateKey: string): readonly string[] {
  return Object.hasOwn(OUTBOX_SECRET_FIELDS, templateKey) ? OUTBOX_SECRET_FIELDS[templateKey]! : [];
}
