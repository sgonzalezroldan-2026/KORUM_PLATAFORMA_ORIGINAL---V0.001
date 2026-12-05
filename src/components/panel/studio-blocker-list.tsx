'use client';

import { useTranslations } from 'next-intl';
import type { PublishBlocker } from '@/core/studio/studio-board';
import { Link } from '@/i18n/navigation';

/**
 * Lo que falta para publicar, en el pie del Estudio (Sprint 4.3), separado de `studio-workbench.tsx` para aligerarlo (Regla 04 §3, Sprint 5.18). Los documentos
 * del titular llevan a los ajustes; lo que falta del destino de una campaña al 0 % lleva a su sección, más abajo (revisión de experiencia del 5.18a3). El texto de cada
 * cosa lo da `textOf`: alguna lleva cifras (la meta máxima, Sprint 5.18b).
 */
/** Lo que solo puede resolver KORUM (la tarifa o la meta máxima): llevan el enlace al soporte del panel (revisión de experiencia del 5.18b). */
const ASK_KORUM: ReadonlySet<PublishBlocker> = new Set<PublishBlocker>(['GATEWAY_NOT_COVERED', 'GOAL_ABOVE_CAP']);

export function StudioBlockerList({ orgSlug, needsKyb, blockers, linkedToExempt, textOf }: { orgSlug: string; needsKyb: boolean; blockers: readonly PublishBlocker[]; linkedToExempt: ReadonlySet<PublishBlocker>; textOf: (blocker: PublishBlocker) => string }) {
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
                {textOf(blocker)}
              </a>
            </li>
          ) : (
            <li key={blocker}>
              {textOf(blocker)}
              {blocker === 'ENTITY_DEBT_OVERDUE' ? (
                // La deuda vencida se ve y se paga en Liquidaciones (Sprint 5.20c2, N60).
                <>
                  {' '}
                  <Link href={`/panel/${orgSlug}/liquidaciones#deudas`} className="inline-flex min-h-11 items-center font-bold text-amber-300 underline underline-offset-4" data-testid="studio-debt-link">
                    {t('blockers.debtLink')}
                  </Link>
                </>
              ) : null}
              {ASK_KORUM.has(blocker) ? (
                <>
                  {' '}
                  <Link href={`/panel/${orgSlug}/soporte`} className="inline-flex min-h-11 items-center font-bold text-amber-300 underline underline-offset-4">
                    {t('blockers.askKorum')}
                  </Link>
                </>
              ) : null}
            </li>
          )
        )}
      </ul>
    </div>
  );
}
