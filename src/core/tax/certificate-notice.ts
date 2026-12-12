import type { Prisma } from '@/generated/prisma/client';
import { dataHmac } from '@/core/security/data-hmac';
import { CONSOLIDATED_DONATION_WHERE } from './donation-consolidation';

/**
 * Aviso `tax.certificateReady` a cada donante con certificado fiscal de un ejercicio (Sprint 3.7): un único email por persona y ejercicio aunque haya donado
 * a varias entidades, la tarea se repita o una campaña lo vuelva a pedir (la clave lleva el email canónico solo como HMAC). Lo usan la tarea del 2 de enero
 * (`MODEL182_REMINDER`) y, desde el Sprint 5.22b (N130 (3)), la campaña que se consigue en un ejercicio ya cerrado, cuyos donantes no estaban en aquel envío.
 */

/** Lo mismo que da certificado (`donationDocumentKind`): Ley 49/2002 verificada, NIF y nombre del donante, y su campaña conseguida (decisión 28). */
export const CERTIFIED_DONATION_WHERE = {
  ...CONSOLIDATED_DONATION_WHERE,
  donorTaxIdHmac: { not: null },
  donorFullName: { not: null },
  canonicalEmail: { not: null },
  organization: { ley49: true, ley49VerifiedAt: { not: null } }
} as const satisfies Prisma.ContributionWhereInput;

/** Lo que el aviso necesita de cada donativo. */
export const CERTIFICATE_NOTICE_SELECT = {
  id: true,
  canonicalEmail: true,
  guestEmail: true,
  locale: true,
  user: { select: { id: true, email: true, locale: true, gdprAnonymizedAt: true } }
} as const satisfies Prisma.ContributionSelect;

type NoticeRow = Prisma.ContributionGetPayload<{ select: typeof CERTIFICATE_NOTICE_SELECT }>;

/** Los mensajes de la bandeja de salida de esos donativos. Una cuenta suprimida no recibe nada; una aportación como invitada va a su email de invitada. */
export function certificateNoticeMessages(rows: readonly NoticeRow[], hmacSecret: string, fiscalYear: number) {
  return rows.flatMap((row) => {
    const account = row.user && !row.user.gdprAnonymizedAt ? row.user : null;
    const toAddress = account?.email ?? (row.user ? null : row.guestEmail);
    if (!toAddress || !row.canonicalEmail) return [];
    return [
      {
        idempotencyKey: `tax.certificateReady:${fiscalYear}:${dataHmac(hmacSecret, 'tax-certificate-notice', row.canonicalEmail)}`,
        templateKey: 'tax.certificateReady',
        locale: account?.locale ?? row.locale,
        toAddress,
        userId: account?.id ?? null,
        payloadJson: { fiscalYear }
      }
    ];
  });
}
