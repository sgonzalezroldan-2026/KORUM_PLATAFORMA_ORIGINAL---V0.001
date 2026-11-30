import type { Prisma } from '@/generated/prisma/client';
import type { SignatureMode } from '@/generated/prisma/enums';
import { notifySigners } from '@/core/jobs/notify';
import type { Db } from '@/lib/db';

/**
 * Avisos al email general de la entidad (Sprint 5.19, decisiones 37 y 151; condiciones para entidades §4.2 y §4.3). No van a una persona, sino al buzón de la
 * entidad: en su idioma (`contentLocale`) y sin `userId`. Se escriben en la bandeja de salida dentro de la transacción de quien llama: si esta se deshace, el
 * aviso también.
 */

type NoticeLocale = NonNullable<Prisma.OutboxMessageCreateManyInput['locale']>;

interface ReleaseNoticeBase {
  /** El modo que acaba de evaluar las firmas en esta misma transacción: no se vuelve a leer, para que un cambio simultáneo no deje una liberación sin aviso. */
  mode: SignatureMode;
  organizationId: string;
  generalEmail: string | null;
  locale: NoticeLocale;
  payoutId: number;
  amountCents: number;
  signerUserIds: readonly string[];
}

/**
 * Firma única: cada liberación de dinero (la liquidación de una campaña o del Fondo de actividades) se avisa al email general de la entidad, para que alguien
 * más la vea. Con doble firma ya la ven dos personas y no se avisa. El email general es opcional (decisión 151): sin él no hay a quién avisar, el panel lo
 * recuerda y la aprobación sigue adelante. Devuelve si se avisó, para la auditoría de la aprobación. Lleva el importe, de qué es y quién firmó.
 */
/** Un aviso al buzón general de la entidad, una sola vez por clave. Devuelve si se escribió. */
async function queueToGeneralEmail(tx: Db, message: { templateKey: string; idempotencyKey: string; organizationId: string; generalEmail: string; locale: NoticeLocale; payload: Prisma.InputJsonObject }): Promise<boolean> {
  const { count } = await tx.outboxMessage.createMany({
    data: [{ idempotencyKey: message.idempotencyKey, templateKey: message.templateKey, locale: message.locale, toAddress: message.generalEmail, organizationId: message.organizationId, payloadJson: message.payload }],
    skipDuplicates: true
  });
  return count > 0;
}

export async function queueReleaseNotice(tx: Db, input: ReleaseNoticeBase & ({ kind: 'CAMPAIGN'; initiativeId: number } | { kind: 'FUND' })): Promise<boolean> {
  if (input.mode !== 'SINGLE' || !input.generalEmail) return false;
  // Quien firma con firma única es Dirección: su nombre y su cargo, para que el aviso diga quién lo liberó.
  const director = await tx.organizationMember.findFirst({ where: { organizationId: input.organizationId, role: 'DIRECTOR', userId: { in: [...input.signerUserIds] } }, select: { roleLabel: true, user: { select: { name: true } } } });
  const signedBy = [director?.user.name, director?.roleLabel].filter((part): part is string => typeof part === 'string' && part.trim() !== '').join(' · ');
  const templateKey = input.kind === 'CAMPAIGN' ? 'payout.released' : 'activityFund.released';
  return queueToGeneralEmail(tx, {
    templateKey,
    idempotencyKey: `${templateKey}:${input.payoutId}`,
    organizationId: input.organizationId,
    generalEmail: input.generalEmail,
    locale: input.locale,
    payload: { payoutId: input.payoutId, amountCents: input.amountCents, ...(input.kind === 'CAMPAIGN' ? { initiativeId: input.initiativeId } : {}), ...(signedBy ? { signedBy } : {}) }
  });
}

/**
 * Entrega automática (Sprint 5.19a2, decisión 148): la plataforma ha entregado sola, sin firmas, el dinero de una campaña o del Fondo de actividades. Se avisa
 * a **quienes firman** y, si la entidad lo tiene, a su **email general**, con cualquier modo de firma: nadie de la entidad lo ha aprobado, así que tienen que
 * enterarse todos. Sale **al aprobarla**, en la misma transacción, antes de que PAYCOMET termine de enviar: así se enteran aunque el envío se quede a medias
 * (auditoría de seguridad del sprint). Sustituye al aviso de «liquidación hecha» de las firmadas, que habla de sus firmas. Devuelve si se avisó al email
 * general, para la auditoría.
 */
export async function queueAutoDeliveryNotices(
  tx: Db,
  input: { organizationId: string; generalEmail: string | null; locale: NoticeLocale; payoutId: number; amountCents: number } & ({ kind: 'CAMPAIGN'; initiativeId: number } | { kind: 'FUND' })
): Promise<boolean> {
  const templateKey = input.kind === 'CAMPAIGN' ? 'payout.autoDelivered' : 'activityFund.autoDelivered';
  const payload = { payoutId: input.payoutId, amountCents: input.amountCents, ...(input.kind === 'CAMPAIGN' ? { initiativeId: input.initiativeId } : {}) };
  await notifySigners(tx, input.organizationId, templateKey, `payout:${input.payoutId}`, payload);
  if (!input.generalEmail) return false;
  // Al buzón de la entidad, que puede leer alguien sin cuenta: sin botón de entrar (`general`).
  return queueToGeneralEmail(tx, { templateKey, idempotencyKey: `${templateKey}:general:${input.payoutId}`, organizationId: input.organizationId, generalEmail: input.generalEmail, locale: input.locale, payload: { ...payload, general: true } });
}

/**
 * El email general de la entidad ha cambiado o se ha quitado: se avisa a la dirección **anterior**, la que recibía los avisos de cada liberación con firma
 * única, para que quien la leía sepa que deja de recibirlos (cada cambio se avisa a quien afecta). Sin la dirección nueva en el texto. Quien llama ya ha
 * reservado el cambio en su tope diario (`GENERAL_EMAIL_CHANGE_RULE`).
 */
export async function queueGeneralEmailChangedNotice(tx: Db, input: { organizationId: string; previousEmail: string; removed: boolean; locale: NoticeLocale; changedAt: Date }): Promise<void> {
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `org.generalEmailChanged:${input.organizationId}:${input.changedAt.getTime()}`,
        templateKey: 'org.generalEmailChanged',
        locale: input.locale,
        toAddress: input.previousEmail,
        organizationId: input.organizationId,
        payloadJson: { removed: input.removed, occurredAt: input.changedAt.toISOString() }
      }
    ],
    skipDuplicates: true
  });
}
