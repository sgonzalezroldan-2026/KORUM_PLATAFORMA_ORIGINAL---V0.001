import { getTranslations } from 'next-intl/server';
import { type EntityPath, type EntityPathStep, type EntityPathStepKey } from '@/core/panel/entity-path';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { portalPath } from '@/lib/seo/portal-routes';

export interface NextMedalLine {
  missing: number;
  required: number;
}

const ICONS = { done: '✅ ', review: '🔎 ', next: '👉 ', pending: '⏳ ' } as const;

/**
 * «Vuestro camino en KORUM» (Sprint 5.27a, decisión 268): los siete pasos del alta a la primera liquidación, para quienes firman por la entidad. Cada paso dice con palabras si está
 * hecho (no solo con un icono), el siguiente lleva a la pantalla donde se hace y los que faltan conservan su enlace. Nunca empieza en cero y, completado, queda el sello
 * «Camino completado» y la frase de la siguiente medalla que ya existe, **sin barra ni cuenta atrás**. Solo lo ve la entidad.
 */
export async function EntityPathCard({ locale, orgSlug, path, signatureMode, forProfitSchool, nextMedal }: { locale: Locale; orgSlug: string; path: EntityPath; signatureMode: 'DOUBLE' | 'SINGLE'; forProfitSchool: boolean; nextMedal: NextMedalLine | null }) {
  const t = await getTranslations({ locale, namespace: 'panel.path' });
  const tMedals = await getTranslations({ locale, namespace: 'panel.medals' });
  const school = forProfitSchool ? 'School' : '';

  const hrefOf = (step: EntityPathStep): { href: string; label: string } | null => {
    switch (step.key) {
      case 'documents':
        return step.state === 'done' || step.state === 'review' ? null : { href: `/panel/${orgSlug}/ajustes#documentos`, label: t('steps.documents.cta') };
      case 'signers':
        return step.state === 'done' ? null : { href: `/panel/${orgSlug}/ajustes#equipo`, label: t('steps.signers.cta') };
      case 'published':
        return step.state === 'done' ? null : { href: `/panel/${orgSlug}/estudio`, label: t('steps.published.cta') };
      case 'firstContribution':
        return step.state === 'done' ? null : { href: portalPath(orgSlug), label: t('steps.firstContribution.cta') };
      case 'registered':
      case 'goalReached':
        return null;
      case 'payout':
        return step.state === 'done' ? { href: `/panel/${orgSlug}/logros`, label: t('steps.payout.ctaDone') } : step.state === 'next' ? { href: `/panel/${orgSlug}/liquidaciones`, label: t('steps.payout.cta') } : null;
    }
  };
  const textOf = (key: EntityPathStepKey, state: EntityPathStep['state']): string => {
    if (state === 'done') return t(`steps.${key}.done${key === 'documents' || key === 'published' || key === 'goalReached' ? school : ''}`);
    if (state === 'review') return t('steps.documents.review');
    if (key === 'signers') return t(signatureMode === 'SINGLE' ? 'steps.signers.todoSingle' : 'steps.signers.todo');
    return t(`steps.${key}.todo${key === 'documents' || key === 'published' || key === 'goalReached' ? school : ''}`);
  };

  if (path.complete) {
    return (
      <section aria-labelledby="path-title" className="korum-trust-vault flex flex-col gap-3 p-4 sm:p-5" data-testid="entity-path" data-complete="true">
        <h2 id="path-title" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t('title')}
        </h2>
        <p className="korum-stamp-badge w-fit" data-testid="entity-path-stamp">
          <span aria-hidden="true">{'★ '}</span>
          {t('complete.stamp')}
        </p>
        <p className="max-w-3xl text-sm text-ink-soft">{t('complete.text')}</p>
        {nextMedal ? <p className="text-sm font-semibold text-varsity-navy">{tMedals('state.NEXT', { missing: nextMedal.missing, required: nextMedal.required })}</p> : null}
        <Link href={`/panel/${orgSlug}/logros`} className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4">
          {t('complete.cta')}
        </Link>
      </section>
    );
  }

  return (
    <section aria-labelledby="path-title" className="korum-trust-vault flex flex-col gap-3 p-4 sm:p-5" data-testid="entity-path">
      <header className="flex flex-col gap-1">
        <h2 id="path-title" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t('title')}
        </h2>
        <p className="max-w-3xl text-sm text-ink-soft">{t('intro')}</p>
      </header>
      <ol aria-label={t('stepsLabel')} className="mobile-stack grid gap-3 md:grid-cols-2">
        {path.steps.map((step) => {
          const link = hrefOf(step);
          const titleKey = step.key === 'published' || step.key === 'goalReached' ? `steps.${step.key}.title${school}` : `steps.${step.key}.title`;
          return (
            <li key={step.key} className="flex flex-col gap-1 rounded-2xl border border-varsity-navy/15 bg-white p-4" data-step={step.key} data-state={step.state}>
              <p className="font-corp text-sm font-extrabold text-varsity-navy">
                <span aria-hidden="true">{ICONS[step.state]}</span>
                {t(titleKey)}
                <span className="ml-2 rounded-full bg-varsity-ivory px-2 py-0.5 text-xs font-bold text-varsity-navy">{t(`state.${step.state}`)}</span>
              </p>
              <p className="text-sm text-ink-soft">{textOf(step.key, step.state)}</p>
              {link ? (
                <Link href={link.href} className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4" data-testid={`path-cta-${step.key}`}>
                  {link.label}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
