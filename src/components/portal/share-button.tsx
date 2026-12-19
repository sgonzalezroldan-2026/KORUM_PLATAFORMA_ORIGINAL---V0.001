'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { Icon } from '@/components/ui/icon';
import { ShareModal, type ShareTarget } from './share-modal';

/**
 * Botón «Compartir» de la ficha, con su propio diálogo. En el listado, un único diálogo atiende a todas las tarjetas. `label` cambia el texto (tras pagar, «Otras formas
 * de compartir»); `onDark`, el estilo sobre el bloque marino de la ficha (propuesta C, Sprint 5.28).
 */
export function ShareButton({ target, label, onDark = false }: { target: ShareTarget; label?: string; onDark?: boolean }) {
  const t = useTranslations('portal.detail');
  const [current, setCurrent] = useState<ShareTarget | null>(null);

  return (
    <>
      <button
        type="button"
        onClick={() => setCurrent(target)}
        className={onDark ? 'inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--radius-control)] border-[1.5px] border-white/45 px-3.5 text-sm font-extrabold text-white hover:bg-white/10' : 'korum-btn-outline'}
      >
        <Icon name="share" />
        {label ?? t('share')}
      </button>
      <ShareModal target={current} prepared={target} onClose={() => setCurrent(null)} />
    </>
  );
}
