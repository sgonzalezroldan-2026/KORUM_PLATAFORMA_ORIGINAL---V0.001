import { getTranslations } from 'next-intl/server';
import { MilestoneShareLink } from '@/components/portal/milestone-share-link';
import type { MilestonesBlock as MilestonesBlockData } from '@/core/public/milestones';
import { whatsappShareUrl } from '@/core/public/whatsapp';
import type { Locale } from '@/i18n/routing';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { portalPath } from '@/lib/seo/portal-routes';

/**
 * Los hitos de la comunidad en la portada de la entidad (Sprint 5.27b, decisión 269): el último sello conseguido, con una frase de agradecimiento y «Compartir este logro», y la hoja
 * «Sellos del curso». Sin ningún sello y con una iniciativa abierta, «La primera mejora del curso ya está en marcha»; si no, no aparece nada (llega ya resuelto: `null` no se pinta).
 * Todo es de la comunidad en conjunto: sin importes, sin nombres de personas y sin decir qué grupo desbloqueó un reto. Servidor: la portada se genera una vez y se regenera cada minuto;
 * solo el enlace de compartir lleva JavaScript.
 */
export async function MilestonesBlock({ block, orgSlug, entityName, locale }: { block: NonNullable<MilestonesBlockData>; orgSlug: string; entityName: string; locale: Locale }) {
  const [t, tStamps] = await Promise.all([getTranslations({ locale, namespace: 'portal.milestones' }), getTranslations({ locale, namespace: 'milestones' })]);

  if (block.kind === 'FIRST_IN_PROGRESS') {
    return (
      <section aria-labelledby="milestones-title" className="rounded-2xl bg-amber-50 p-4 text-amber-950" data-testid="milestones-in-progress">
        <h2 id="milestones-title" className="font-joy text-lg font-semibold">
          {t(block.forProfitSchool ? 'inProgressSchool' : 'inProgress')}
        </h2>
        <p className="mt-1 text-sm font-semibold">{t('inProgressHint')}</p>
      </section>
    );
  }

  const { milestones } = block;
  const latest = milestones.latest;
  if (!latest) return null;
  const headline = tStamps(`latest.${latest.key}`);
  const shareHref = whatsappShareUrl(t('shareMessage', { headline, entity: entityName }), absoluteUrl(locale, portalPath(orgSlug)));

  return (
    <section aria-labelledby="milestones-title" className="flex flex-col gap-4" data-testid="milestones">
      <div className="flex flex-col gap-3 rounded-2xl border border-patio-rule bg-white p-4 sm:p-5">
        <h2 id="milestones-title" className="font-joy text-xl font-semibold text-varsity-navy">
          {t('title')}
        </h2>
        <p className="korum-stamp-badge w-fit" data-testid="milestone-latest" data-milestone={latest.key}>
          <span aria-hidden="true">{'★ '}</span>
          {headline}
        </p>
        <p className="max-w-2xl text-sm text-ink-soft">{t(milestones.forProfitSchool ? 'thanksSchool' : 'thanks')}</p>
        <MilestoneShareLink href={shareHref} orgSlug={orgSlug} label={t('share')} />
      </div>
      <div className="flex flex-col gap-3 rounded-2xl border border-patio-rule bg-white p-4 sm:p-5">
        <h2 id="milestones-sheet-title" className="font-joy text-xl font-semibold text-varsity-navy">
          {t('sheetTitle', { course: milestones.course })}
        </h2>
        <ul aria-labelledby="milestones-sheet-title" className="flex flex-wrap gap-x-3 gap-y-4 py-1" data-testid="milestone-sheet">
          {milestones.stamps.map((stamp, index) => (
            <li key={stamp.key} data-milestone={stamp.key}>
              <span className={`korum-stamp-badge text-sm uppercase ${index % 2 === 1 ? '[transform:rotate(1.5deg)]' : ''}`}>{tStamps(`stamp.${stamp.key}`)}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
