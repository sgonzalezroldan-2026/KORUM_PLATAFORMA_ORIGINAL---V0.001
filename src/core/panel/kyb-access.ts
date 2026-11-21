import type { SessionActor } from '@/repositories/tenant-guard';

/**
 * Quién abre un documento del titular (decisión 92, `L-042`; política de privacidad §3.9). La guardia de la entidad ya ha decidido que la sesión es una persona
 * firmante de la entidad o el Super-Admin; aquí se añade la regla del documento de identidad de quien representa: **solo quien lo subió y el Super-Admin**. Los
 * demás documentos (CIF, estatutos, titularidad de la cuenta, Ley 49/2002) los abre cualquiera de las personas firmantes, como hasta ahora.
 *
 * Un documento de identidad sin autor guardado no lo abre nadie de la entidad: solo KORUM.
 */
export function canOpenKybDocument(actor: SessionActor, document: { kind: string; uploadedById: string | null }): boolean {
  if (document.kind !== 'REPRESENTATIVE_ID') return true;
  if (actor.kind !== 'user') return false;
  if (actor.isSuperadmin) return true;
  return document.uploadedById !== null && document.uploadedById === actor.userId;
}
