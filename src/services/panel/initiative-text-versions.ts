import type { Db } from '@/lib/db';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';

/**
 * Textos anteriores de una campaña que ya recauda (Sprint 5.18, `L-096`). Con la campaña publicada, la entidad puede cambiar lo que no mueve dinero (descripción,
 * reto, placa, desglose público); antes de escribir lo nuevo se guarda lo que había, con desde cuándo y hasta cuándo se vio, para poder enseñar en una
 * reclamación o un contracargo lo que leyó quien aportó. Va al expediente de la campaña y de cada aportación. La base de datos no deja cambiarlo ni borrarlo
 * antes de 6 años. Se escribe en la transacción del guardado, con la fila de la campaña ya bloqueada.
 */

export interface PublicText {
  description: string;
  rewardEnabled: boolean;
  rewardText: string | null;
  showPublicBreakdown: boolean;
  plaqueEnabled: boolean;
  targetFamiliesPerCourse: number;
}

export const PUBLIC_TEXT_SELECT = { description: true, rewardEnabled: true, rewardText: true, showPublicBreakdown: true, plaqueEnabled: true, targetFamiliesPerCourse: true } as const;

/** ¿Cambia algo de lo que se ve en la ficha? */
export function publicTextChanged(before: PublicText, after: PublicText): boolean {
  return (
    before.description !== after.description ||
    before.rewardEnabled !== after.rewardEnabled ||
    (before.rewardText ?? null) !== (after.rewardText ?? null) ||
    before.showPublicBreakdown !== after.showPublicBreakdown ||
    before.plaqueEnabled !== after.plaqueEnabled ||
    before.targetFamiliesPerCourse !== after.targetFamiliesPerCourse
  );
}

/**
 * Guarda el texto que se sustituye. Desde cuándo valía: el cambio anterior o, si es el primero, la publicación (la aceptación aplicada); `null` en una campaña
 * publicada antes del Sprint 5.18 sin cambios previos. Devuelve si había algo que guardar.
 */
export async function keepReplacedText(
  tx: Db,
  signer: Extract<SessionActor, { kind: 'user' }>,
  input: { organizationId: string; initiativeId: number; before: PublicText; after: PublicText; now: Date }
): Promise<boolean> {
  if (!publicTextChanged(input.before, input.after)) return false;
  const [previous, published] = await Promise.all([
    tx.initiativeTextVersion.findFirst({ where: { initiativeId: input.initiativeId }, orderBy: { id: 'desc' }, select: { replacedAt: true } }),
    tx.tariffAcceptance.findFirst({ where: { initiativeId: input.initiativeId, publishedAt: { not: null } }, select: { publishedAt: true } })
  ]);
  const validFrom = previous?.replacedAt ?? published?.publishedAt ?? null;
  const { before } = input;
  const version = await tx.initiativeTextVersion.create({
    data: {
      initiativeId: input.initiativeId,
      organizationId: input.organizationId,
      // Campo a campo: quien llama puede traer la fila entera de la campaña.
      description: before.description,
      rewardEnabled: before.rewardEnabled,
      rewardText: before.rewardText ?? null,
      showPublicBreakdown: before.showPublicBreakdown,
      plaqueEnabled: before.plaqueEnabled,
      targetFamiliesPerCourse: before.targetFamiliesPerCourse,
      validFrom: validFrom && validFrom.getTime() <= input.now.getTime() ? validFrom : null,
      replacedAt: input.now,
      replacedById: signer.userId
    },
    select: { id: true }
  });
  await recordAudit(
    tx,
    signer,
    { action: 'studio.public_text_changed', organizationId: input.organizationId, targetType: 'Initiative', targetId: String(input.initiativeId), metadata: { initiativeId: input.initiativeId, versionId: version.id, descriptionLength: input.after.description.length } },
    { required: true }
  );
  return true;
}
