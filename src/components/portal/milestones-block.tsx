import { getTranslations } from 'next-intl/server';
import { MilestoneShareLink } from '@/components/portal/milestone-share-link';
import { Icon } from '@/components/ui/icon';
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
      <section aria-labelledby="milestones-title" className="korum-card korum-card-accent" data-testid="milestones-in-progress">
        <h2 id="milestones-title" className="font-joy text-xl font-semibold text-varsity-navy">
          {t(block.forProfitSchool ? 'inProgressSchool' : 'inProgress')}
        </h2>
        <p className="mt-1 text-sm font-semibold text-ink-soft">{t('inProgressHint')}</p>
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
      {/* La celebración (propuesta C, Sprint 5.28): bloque marino con el último sello como titular de celebración en Fredoka; la estrella grande es decorativa. */}
      <div className="korum-navy-block relative flex flex-col gap-3 overflow-hidden px-5 py-6">
        <Icon name="star" size={140} strokeWidth={1.25} className="pointer-events-none absolute -top-6 -right-8 text-varsity-gold opacity-20" />
        <h2 id="milestones-title" className="relative text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">
          {t('title')}
        </h2>
        <p className="relative font-joy text-[1.625rem] leading-tight font-semibold text-white" data-testid="milestone-latest" data-milestone={latest.key}>
          {headline}
        </p>
        <p className="relative max-w-2xl text-[0.9375rem] text-slate-200">{t(milestones.forProfitSchool ? 'thanksSchool' : 'thanks')}</p>
        <div className="relative">
          <MilestoneShareLink href={shareHref} orgSlug={orgSlug} label={t('share')} />
        </div>
      </div>
      <div className="korum-card flex flex-col gap-3.5">
        <h2 id="milestones-sheet-title" className="korum-section-title text-xl">
          {t('sheetTitle', { course: milestones.course })}
        </h2>
        {/* Cada sello, una placa marino con el filo dorado discontinuo (el parche cosido); el último, a lo ancho si queda solo en su fila. */}
        <ul aria-labelledby="milestones-sheet-title" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5" data-testid="milestone-sheet">
          {milestones.stamps.map((stamp, index) => (
            <li
              key={stamp.key}
              data-milestone={stamp.key}
              className={`rounded-xl bg-varsity-navy p-1 ${index === milestones.stamps.length - 1 && index % 2 === 0 ? 'max-sm:col-span-2' : ''}`}
            >
              <span className="flex h-full min-h-[4.75rem] flex-col items-center justify-center gap-1.5 rounded-[0.5625rem] border-[1.5px] border-dashed border-varsity-gold px-2 py-2.5 text-center text-xs leading-tight font-extrabold tracking-[0.06em] text-white uppercase">
                <Icon name="star" size={18} className="text-varsity-gold" />
                {tStamps(`stamp.${stamp.key}`)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
