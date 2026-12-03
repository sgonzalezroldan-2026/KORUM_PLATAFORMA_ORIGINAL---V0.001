'use client';

import { useTranslations } from 'next-intl';
import { exemptSlotsLeft, type ExemptSlots } from '@/core/studio/exempt-slots';
import type { SemanticLockView } from '@/core/studio/studio-board';

/**
 * Campañas al 0 % que le quedan a la entidad en el curso (Sprint 5.20a2, decisiones 169 a 171), junto a la pizarra de una campaña con presupuesto de categoría
 * al 0 %. Con plazas, cuántas quedan (contando la que se envía); sin ellas, que esta se publica con la comisión de su tramo y sin revisión. La que ya tiene su plaza
 * (en revisión o aprobada) no se cuenta contra sí misma. En las dos, que la pasarela de pago se aplica siempre: es el coste de un tercero, no comisión de KORUM.
 */
export function StudioExemptSlotsNotice({ lock, slots, initiativeId }: { lock: SemanticLockView; slots: ExemptSlots | undefined; initiativeId: number | null }) {
  const t = useTranslations('panel.studio.exemptSlots');
  if (!lock.requested || lock.blocked || !slots) return null;
  if (lock.slotsExhausted) {
    return (
      <div role="status" className="rounded-2xl border-2 border-amber-600 bg-amber-50 p-3.5 text-sm text-amber-950" data-testid="studio-exempt-slots-exhausted">
        <p className="font-extrabold">{t('exhaustedTitle', { cap: slots.cap, used: slots.usedCount })}</p>
        <p>{t('exhaustedBody', { cap: slots.cap })}</p>
        <p data-testid="studio-exempt-slots-gateway">{t('gatewayAlways')}</p>
      </div>
    );
  }
  const holder = initiativeId !== null && slots.holderIds.includes(initiativeId);
  return (
    <p role="status" className="rounded-xl border border-varsity-emerald/40 bg-emerald-50 p-3 text-sm text-emerald-950" data-testid="studio-exempt-slots-left">
      {`${holder ? t('holder') : t('left', { left: exemptSlotsLeft(slots), cap: slots.cap })} ${t('gatewayAlways')}`}
    </p>
  );
}
