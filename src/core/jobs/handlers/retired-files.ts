import type { Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import type { StorageProvider } from '@/services/storage/storage-provider';

/**
 * Las imágenes públicas retiradas (sustituidas, quitadas por la entidad o por KORUM, o las de un comercio rechazado) dejan de servirse al momento, pero su objeto
 * puede haberse quedado en el almacén, con su dirección directa (`L-102`, Sprint 5.24a). Cada día se borra lo que aún no está confirmado; borrar un objeto que ya
 * no existe no es un fallo, así que repetirlo es seguro.
 */
export async function removeRetiredPublicFiles(db: Db, storage: () => StorageProvider, now: Date, limit: number): Promise<{ removed: number; failed: number }> {
  const files = await db.fileAsset.findMany({
    where: { visibility: 'PUBLIC', deletedAt: { not: null }, storageRemovedAt: null },
    orderBy: { deletedAt: 'asc' },
    take: limit,
    select: { id: true, bucket: true, objectKey: true }
  });
  const result = { removed: 0, failed: 0 };
  // Solo se pide el almacén si hay algo que borrar.
  if (files.length === 0) return result;
  const provider = storage();
  for (const file of files) {
    try {
      await provider.remove(file.bucket, file.objectKey);
      await db.fileAsset.update({ where: { id: file.id }, data: { storageRemovedAt: now } });
      result.removed += 1;
    } catch (error) {
      reportError(error, { job: 'removeRetiredPublicFiles', fileAssetId: file.id });
      result.failed += 1;
    }
  }
  return result;
}
