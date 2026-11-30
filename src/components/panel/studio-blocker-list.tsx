'use client';

import { useTranslations } from 'next-intl';
import type { PublishBlocker } from '@/core/studio/studio-board';
import { Link } from '@/i18n/navigation';

/**
 * Lo que falta para publicar, en el pie del Estudio (Sprint 4.3), separado de `studio-workbench.tsx` para aligerarlo (Regla 04 §3, Sprint 5.18). Los documentos
 * del titular llevan a los ajustes; lo que falta del destino de una campaña al 0 % lleva a su sección, más abajo (revisión de experiencia del 5.18a3).
 */
export function StudioBlockerList({ orgSlug, needsKyb, blockers, linkedToExempt }: { orgSlug: string; needsKyb: boolean; blockers: readonly PublishBlocker[]; linkedToExempt: ReadonlySet<PublishBlocker> }) {
  const t = useTranslations('panel.studio');
  if (blockers.length === 0 && !needsKyb) return null;
  return (
    <div className="rounded-xl bg-white/10 p-3 text-sm text-slate-100" data-testid="studio-blockers">
      <p className="font-bold">{t('blockers.title')}</p>
      <ul className="ms-5 mt-1 list-disc">
        {needsKyb ? (
          <li>
            {t('blockers.KYB')}{' '}
            <Link href={`/panel/${orgSlug}/ajustes#documentos`} className="font-bold text-amber-300 underline underline-offset-4">
              {t('blockers.kybLink')}
            </Link>
          </li>
        ) : null}
        {blockers.map((blocker) =>
          linkedToExempt.has(blocker) ? (
            <li key={blocker}>
              <a href="#studio-exempt-title" className="inline-flex min-h-11 items-center font-bold text-amber-300 underline underline-offset-4">
                {t(`blockers.${blocker}`)}
              </a>
            </li>
          ) : (
            <li key={blocker}>{t(`blockers.${blocker}`)}</li>
          )
        )}
      </ul>
    </div>
  );
}
