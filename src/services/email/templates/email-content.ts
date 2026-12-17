import type { ZodType } from 'zod';
import type { EmailAttachment } from '../email-provider';

/**
 * Contenido de un email ya traducido y listo para pintar. Todas las plantillas del catálogo (EXPERIENCIA_DE_PRODUCTO §4) producen esta
 * misma forma, así que hay un único diseño (`EmailLayout`) y un único generador de texto plano: los emails no pueden divergir entre sí
 * ni entre idiomas. Regla del catálogo: un único botón principal.
 */
export interface EmailContent {
  subject: string;
  /** Primera línea que se ve en la bandeja de entrada, antes de abrir el email. */
  preheader: string;
  title: string;
  paragraphs: string[];
  facts: Array<{ label: string; value: string }>;
  button?: { label: string; url: string };
  /**
   * Enlaces de texto, pequeños y debajo del botón (Sprint 5.25a): lo que el botón ya no lleva («Ver la iniciativa» cuando el botón es compartir) y la ayuda
   * («¿Algún problema con este pago?»). Nunca compiten con el botón principal único.
   */
  links?: Array<{ label: string; url: string }>;
  /** Código de un solo uso que debe leerse y copiarse de un vistazo: se pinta grande, aparte de los datos. */
  highlight?: { label: string; value: string };
  footnote?: string;
  /** Enlace para darse de baja de esta clase de emails (LSSI art. 21.2, Sprint 5.16c): va al final, pequeño, aparte del botón principal. */
  unsubscribe?: { label: string; url: string };
  /**
   * Factura simplificada de la compra (Sprint 5.20b, decisión 21): número, importes con su IVA y el enlace al PDF, en un bloque propio debajo de los datos. La
   * pone quien compone el email, no la plantilla.
   */
  invoice?: {
    title: string;
    facts: Array<{ label: string; value: string }>;
    note: string;
    link: { label: string; url: string };
    /** QR tributario de una factura enviada a la AEAT (Sprint 5.23): «QR tributario:», la leyenda, el aviso del adjunto y el enlace para comprobarla. */
    verifactu?: { title: string; legend: string; attached: string; link: { label: string; url: string } };
  };
  /** Pie legal: operación de la persona con una entidad (`transactional`), aviso a quien gestiona una entidad (`organization`), acción sobre la cuenta (`account`), recordatorio con baja a quien gestiona (`reminder`) o resumen a KORUM (`superadmin`). */
  footer: 'transactional' | 'organization' | 'account' | 'reminder' | 'superadmin';
  attachments?: EmailAttachment[];
}

export type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface TemplateContext {
  locale: 'es' | 'ca' | 'en';
  t: Translate;
  formatMoney: (cents: number) => string;
  formatDate: (value: Date | string) => string;
  /** Fecha y hora en Europe/Madrid, para plazos que vencen a una hora concreta. */
  formatDateTime: (value: Date | string) => string;
  /** URL pública absoluta de una ruta de la aplicación, con el prefijo del idioma. */
  url: (path: string) => string;
  /** Cuándo se escribió el mensaje en la bandeja (fecha estable para el calendario). */
  createdAt: Date;
  /** Cuándo se envía: el avance de una campaña y si aún admite pagos se cuentan con esta hora, no con la de escribirlo (Sprint 5.25a). */
  sentAt: Date;
  organization?: { name: string; legalName: string; slug: string };
  initiative?: {
    id: number;
    title: string;
    closesAt: Date;
    goalCents: number;
    raisedCents: number;
    totalContributions: number;
    /** Bonificación del Auto-Impulso aplicada al cerrar (Sprint 5.21, decisión 239); 0 si no hay. */
    selfBoostCents?: number;
    ticketSubtype: 'EVENT' | 'VOUCHER' | null;
    ticketVenue: string | null;
    /** Validez de los vales de una venta de vales (Sprint 5.14b); `null` en cualquier otra campaña. */
    voucherValidUntil?: Date | null;
    /** Estado al enviar el mensaje (no al escribirlo): un aviso que sale tarde dice lo que ya es verdad (Sprint 5.5b). */
    status?: string;
    /** `BUDGET` (campaña con presupuesto) o `TICKETING` (entradas y vales): el recibo solo cuenta lo que falta en una campaña (Sprint 5.25a). */
    format?: string;
    /** Agradecimiento que escribe la entidad al publicar el Después (Sprint 5.25a, R-06): ya saneado y con su tope al guardarse. */
    thanksMessage?: string | null;
    /** Con una suspensión activa de la campaña o de toda la entidad al enviar: no se invita a compartirla (Sprint 5.25a). */
    suspended?: boolean;
  };
  /** `QR_HMAC_SECRET`: solo lo usa la entrada, para componer su QR al enviar (el mensaje no lo lleva). */
  qrSecret?: string;
  /** Ruta de la baja de los recordatorios de esta persona (Sprint 5.25d); la pone quien envía, con su secreto. */
  reminderOptOutPath?: string;
}

/**
 * Factura simplificada de la compra de un email (Sprint 5.20b), leída al enviar: la emitida con lo que ya la rectifica, o «en preparación» si la emisión
 * quedó pendiente. La URL es el enlace firmado del PDF, que vale en los dos casos.
 */
export type EmailInvoice =
  | {
      status: 'ISSUED';
      invoiceNumber: string;
      issuedAt: Date;
      issuerName: string | null;
      issuerTaxId: string | null;
      lines: ReadonlyArray<{ kind: string; totalAmountCents: number }>;
      baseAmountCents: number;
      taxAmountCents: number;
      totalAmountCents: number;
      /** Suma de sus rectificativas (negativa si hubo devoluciones; 0 sin ninguna). */
      rectifiedCents: number;
      url: string;
      /** Dirección del QR tributario de la AEAT; `null` si la factura no se envía (Sprint 5.23, decisión 246). */
      verifactuQrUrl: string | null;
    }
  | { status: 'PENDING'; url: string };

export interface TemplateDefinition<Payload> {
  /** Forma esperada de `payloadJson`. Un mensaje que no la cumple es un error nuestro y se marca como fallido, no se reintenta. */
  schema: ZodType<Payload>;
  /** Campos del payload que son secretos de un solo uso (enlaces, códigos): se borran del mensaje en cuanto se envía o se cancela. */
  secretFields?: readonly string[];
  /** Hace falta una iniciativa (`initiativeId` en el payload) o una entidad (`organizationId` del mensaje) para componer el texto. */
  needs?: 'initiative' | 'organization';
  /** Quién aparece como remitente: por defecto, la entidad («Entidad vía KORUM»); `platform` lo deja como KORUM (un texto que escribe el equipo de KORUM no debe parecer del centro). */
  sender?: 'organization' | 'platform';
  /** Lleva el enlace de baja de los recordatorios a las entidades (Sprint 5.25d, LSSI art. 21.2). */
  reminderOptOut?: boolean;
  /** El email de una compra lleva el bloque de su factura simplificada (`contributionId` en el payload; Sprint 5.20b). */
  invoice?: boolean;
  /**
   * ¿Sigue teniendo sentido al enviarlo? Se comprueba con los datos leídos al enviar; si no, el mensaje se cancela sin enviarse (Sprint 5.25a: el aviso de las
   * últimas 72 horas de una campaña que entretanto llegó a su meta). Sin ella, siempre se envía.
   */
  stillRelevant?: (context: Pick<TemplateContext, 'organization' | 'initiative'>, now: Date) => boolean;
  build: (payload: Payload, context: TemplateContext) => EmailContent | Promise<EmailContent>;
}
