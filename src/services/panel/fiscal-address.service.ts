import { fiscalAddressSchema } from '@/core/onboarding/fiscal-address';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { KybRejectedError, requireSigner } from './kyb.service';

/**
 * Domicilio fiscal de la entidad (calle y número; decisión 183): sale en la factura de KORUM a la entidad, junto con su código postal, municipio y provincia. Lo guardan
 * las personas firmantes con el segundo factor, en cualquier estado del KYB y también con la entidad suspendida (como los documentos, condiciones §15.2): el Super-Admin
 * lo ve, no lo cambia. Una vez escrito se cambia, no se borra: una factura sin domicilio sale incompleta y la consola lo avisa.
 *
 * La entidad se bloquea con una escritura antes de leer el «antes», como el resto de ajustes: dos guardados a la vez se ordenan, y un envío del KYB a la vez ve el domicilio
 * ya guardado. El valor no consta en la auditoría (puede ser el de una vivienda): solo que cambió y si había uno antes.
 */

export interface SaveFiscalAddressResult {
  fiscalAddress: string;
  changed: boolean;
}

export async function saveFiscalAddress(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, now: Date = new Date()): Promise<SaveFiscalAddressResult> {
  const signer = await requireSigner(db, actor, organizationId, 'organization.fiscal_address_update');
  const parsed = fiscalAddressSchema.safeParse(typeof raw === 'object' && raw !== null && 'fiscalAddress' in raw ? raw.fiscalAddress : undefined);
  if (!parsed.success) throw new KybRejectedError('INVALID', ['fiscalAddress']);
  const fiscalAddress = parsed.data;
  return inTransaction(db, async (tx) => {
    await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
    const before = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { fiscalAddress: true } });
    if (before.fiscalAddress === fiscalAddress) return { fiscalAddress, changed: false };
    await tx.organization.update({ where: { id: organizationId }, data: { fiscalAddress } });
    await recordAudit(
      tx,
      signer,
      { action: 'organization.fiscal_address_updated', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { changed: true, hadBefore: before.fiscalAddress !== null } },
      { required: true }
    );
    return { fiscalAddress, changed: true };
  });
}
