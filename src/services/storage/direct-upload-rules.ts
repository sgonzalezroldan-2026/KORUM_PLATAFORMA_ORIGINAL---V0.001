import { RETENTION } from '@/core/privacy/retention-policy';
import { extensionMatches, FILE_RULES, type DetectedType } from './file-rules';

/**
 * Subida directa al almacén (Sprint 5.11b, P18.4). Una función de Vercel no admite más de 4,5 MB de cuerpo, así que los ficheros grandes no pasan por el
 * servidor: el navegador pide un permiso, sube el fichero **a una zona de espera del cubo privado** con una URL firmada y después el servidor lo lee de ahí,
 * lo comprueba entero con `uploadFile` (tipo real, tamaño, extensión, metadatos fuera) y lo guarda en su sitio definitivo. Lo que hay en la zona de espera no
 * vale para nada hasta entonces: no tiene `FileAsset`, nadie puede abrirlo y la purga lo borra.
 *
 * Solo los usos que lo necesitan: las fotos Antes / Después de un logro, que llegan del móvil sin reducir (se reducen a 1.600 px antes de publicarse, así que el
 * tope de 8 MB es el del original), y el justificante de una liquidación (factura, proforma o albarán escaneado), hasta 10 MB.
 */

const MB = 1024 * 1024;
const IMAGES: readonly DetectedType[] = ['image/png', 'image/jpeg', 'image/webp'];

export const DIRECT_UPLOAD_PURPOSES = ['INITIATIVE_BEFORE', 'INITIATIVE_AFTER', 'PROVIDER_INVOICE'] as const;
export type DirectUploadPurpose = (typeof DIRECT_UPLOAD_PURPOSES)[number];

export interface DirectUploadRule {
  /** Tope del fichero que sube el navegador. En las fotos, el del original: lo que se publica es la versión reducida, con el tope de `FILE_RULES`. */
  maxBytes: number;
  types: readonly DetectedType[];
}

export const DIRECT_UPLOAD_RULES: Record<DirectUploadPurpose, DirectUploadRule> = {
  INITIATIVE_BEFORE: { maxBytes: 8 * MB, types: IMAGES },
  INITIATIVE_AFTER: { maxBytes: 8 * MB, types: IMAGES },
  PROVIDER_INVOICE: { maxBytes: FILE_RULES.PROVIDER_INVOICE.maxBytes, types: FILE_RULES.PROVIDER_INVOICE.types }
};

/** El permiso vale 30 minutos: de sobra para subir 10 MB desde un móvil con poca cobertura, y poco para guardarlo y usarlo más tarde. */
export const DIRECT_UPLOAD_TTL_MS = 30 * 60 * 1000;
/** Lo que queda en la zona de espera (subido y nunca confirmado, o confirmado sin que se llegara a borrar) se borra en la purga un día después de caducar (tabla de plazos §3.9). */
export const DIRECT_UPLOAD_PURGE_AFTER_MS = RETENTION.stagedUploadDaysAfterExpiry * 24 * 60 * 60 * 1000;
/** Permisos por persona y hora: cada uno es una fila y una URL firmada del almacén. Una persona que firma sube unas pocas fotos y facturas. */
export const DIRECT_UPLOADS_PER_HOUR = 30;

export type DirectUploadRejection = 'EMPTY' | 'TOO_LARGE' | 'TYPE_NOT_ALLOWED' | 'EXTENSION_MISMATCH';

/** La extensión del nombre que da el navegador, en minúsculas, o `null` si no tiene. Solo se guarda eso: el nombre puede llevar datos de una persona. */
export function fileExtension(fileName: string | undefined): string | null {
  if (!fileName?.includes('.')) return null;
  const extension = fileName.split('.').pop()?.toLowerCase() ?? '';
  return /^[a-z0-9]{1,8}$/.test(extension) ? extension : null;
}

/**
 * Primer filtro, con lo que dice el navegador antes de subir nada: tamaño, tipo declarado y extensión. Es solo para no dar permiso a lo que se rechazaría; lo
 * que manda es la comprobación del contenido al confirmar.
 */
export function directUploadRejection(purpose: DirectUploadPurpose, input: { sizeBytes: number; mimeType: string; fileName?: string }): DirectUploadRejection | null {
  const rule = DIRECT_UPLOAD_RULES[purpose];
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) return 'EMPTY';
  if (input.sizeBytes > rule.maxBytes) return 'TOO_LARGE';
  const declared = input.mimeType.split(';')[0]?.trim().toLowerCase() as DetectedType;
  if (!rule.types.includes(declared)) return 'TYPE_NOT_ALLOWED';
  if (!extensionMatches(input.fileName, declared)) return 'EXTENSION_MISMATCH';
  return null;
}

/** Clave en la zona de espera: la fabrica el servidor, con la entidad y el uso, nunca con el nombre del fichero. */
export const stagingObjectKey = (organizationId: string, purpose: DirectUploadPurpose, uploadId: string) => `staging/${organizationId}/${purpose.toLowerCase()}/${uploadId}`;
