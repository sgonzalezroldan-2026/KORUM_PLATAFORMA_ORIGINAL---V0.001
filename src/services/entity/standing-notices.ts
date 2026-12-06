import { notifySigners } from '@/core/jobs/notify';
import type { Prisma } from '@/generated/prisma/client';
import type { Db } from '@/lib/db';
import { getSetting, InvalidSettingError } from '@/services/settings/settings.service';

/**
 * Avisos de la baja y de la suspensión (`org.standing`, Sprint 5.10d): a las personas que firman y al email general de la entidad (condiciones §15.1 y §15.2), en
 * la bandeja de salida y dentro de la transacción del cambio. La clave de idempotencia lleva el motivo, así que repetir la tarea no duplica el aviso. El email
 * general recibe el aviso en el idioma en que la entidad redacta sus contenidos. Devuelve los ids escritos para enviarlos al momento.
 */

export type StandingStage = 'SUSPENDED' | 'LIFTED' | 'CLOSURE_ANNOUNCED' | 'CLOSURE_CANCELLED' | 'EXIT_REQUESTED' | 'EXIT_CANCELLED' | 'EXIT_OPERATIONAL' | 'DOWNLOAD_WINDOW' | 'CLOSED' | 'FUNDS_REFUND' | 'FUNDS_RELEASE' | 'FUND_RELEASE';

/** Email de soporte de KORUM, si está configurado en la consola (el aviso de una suspensión lo da para pedir la revisión). */
export async function korumSupportEmail(db: Db): Promise<string | undefined> {
  try {
    const company = await getSetting(db, 'platform.company');
    return company?.supportEmail || company?.privacyEmail || undefined;
  } catch (error) {
    if (error instanceof InvalidSettingError) return undefined;
    throw error;
  }
}

export async function queueStandingNotice(tx: Db, organizationId: string, subjectKey: string, payload: { stage: StandingStage; occurredAt: Date } & Record<string, string | undefined | Date>): Promise<number[]> {
  const json: Prisma.InputJsonObject = Object.fromEntries(
    Object.entries(payload)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, value instanceof Date ? value.toISOString() : (value as string)])
  );
  const before = await tx.outboxMessage.findMany({ where: { templateKey: 'org.standing', idempotencyKey: { startsWith: `org.standing:${subjectKey}:` } }, select: { id: true } });
  await notifySigners(tx, organizationId, 'org.standing', subjectKey, json);
  const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { generalEmail: true, contentLocale: true } });
  if (organization?.generalEmail) {
    await tx.outboxMessage.createMany({
      data: [{ idempotencyKey: `org.standing:${subjectKey}:general`, templateKey: 'org.standing', locale: organization.contentLocale, toAddress: organization.generalEmail, organizationId, payloadJson: json }],
      skipDuplicates: true
    });
  }
  const known = new Set(before.map((row) => row.id));
  const after = await tx.outboxMessage.findMany({ where: { templateKey: 'org.standing', idempotencyKey: { startsWith: `org.standing:${subjectKey}:` } }, select: { id: true } });
  return after.map((row) => row.id).filter((id) => !known.has(id));
}
