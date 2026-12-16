import { getTranslations } from 'next-intl/server';
import { StatusBadge } from '@/components/ui/status-badge';
import { templatesFor, templateTextKey } from '@/core/studio/campaign-templates';
import type { StudioVertical } from '@/core/studio/studio-draft';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { TemplateArt } from './template-illustration';

/**
 * Punto de entrada del Estudio (`studio-select-initiative` del prototipo, «+ Nueva iniciativa» y «+ Nueva taquilla»): las campañas que ya tiene la
 * entidad, tres botones para empezar en blanco (presupuesto, evento con entradas y, desde el Sprint 5.14b, venta de vales) y las plantillas listas para usar. Una plantilla solo rellena textos y, en taquilla, un precio y un aforo de
 * partida: el presupuesto de un proveedor lo escribe siempre la entidad.
 */

type Status = Parameters<typeof StatusBadge>[0]['status'];

/** Las que están en marcha primero, después los borradores y al final lo terminado (Sprint 5.25b, R-18). Dentro de cada grupo, la más nueva. */
const STATUS_ORDER: Record<Status, number> = { FUNDRAISING: 0, GOAL_REACHED: 1, EXPIRED: 2, RESIZE_VOTING: 3, REFUNDING: 4, BUDGETING: 5, CLOSED: 6, REFUNDED: 7, CANCELLED: 8 };

export interface StudioPickerProps {
  locale: Locale;
  orgSlug: string;
  vertical: StudioVertical;
  /** Colegio con ánimo de lucro (Sprint 5.22b, decisiones 42 y 51): solo entradas y vales, sin campañas con presupuesto. */
  forProfitSchool?: boolean;
  canCreate: boolean;
  initiatives: Array<{ id: number; walletEscrowId: string; title: string; format: 'BUDGET' | 'TICKETING'; ticketSubtype: 'EVENT' | 'VOUCHER' | null; status: string }>;
  maxDrafts: number;
}

export async function StudioPicker({ locale, orgSlug, vertical, forProfitSchool = false, canCreate, initiatives, maxDrafts }: StudioPickerProps) {
  const t = await getTranslations({ locale, namespace: 'panel.studio' });
  const base = `/panel/${orgSlug}/estudio`;
  const templates = templatesFor(vertical).filter((template) => !forProfitSchool || template.format === 'TICKETING');
  const ordered = [...initiatives].sort((a, b) => STATUS_ORDER[a.status as Status] - STATUS_ORDER[b.status as Status]);
  const option = 'inline-flex min-h-11 items-center gap-2 rounded-xl px-3 font-bold text-varsity-navy underline-offset-4 hover:underline';

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="studio-new" className="flex flex-col gap-3">
        <h2 id="studio-new" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t(forProfitSchool ? 'picker.newTitleSchool' : 'picker.newTitle')}
        </h2>
        {forProfitSchool ? (
          <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950" data-testid="studio-for-profit">
            {t('picker.forProfitSchool')}
          </p>
        ) : null}
        {canCreate ? (
          <details className="group self-start" data-testid="studio-new-menu">
            <summary className="tactile-btn cursor-pointer list-none [&::-webkit-details-marker]:hidden">
              {t('picker.new')}
              <span aria-hidden="true" className="transition-transform group-open:rotate-180 motion-reduce:transition-none">{' ▾'}</span>
            </summary>
            <ul className="korum-trust-vault mt-2 flex flex-col p-2">
              {forProfitSchool ? null : (
                <li>
                  <Link href={`${base}?nueva=presupuesto`} className={option} data-testid="studio-new-budget">
                    <span aria-hidden="true">{'🏗️'}</span>
                    {t('picker.newBudget')}
                  </Link>
                </li>
              )}
              <li>
                <Link href={`${base}?nueva=taquilla`} className={option} data-testid="studio-new-ticketing">
                  <span aria-hidden="true">{'🎟️'}</span>
                  {t('picker.newTicketing')}
                </Link>
              </li>
              <li>
                <Link href={`${base}?nueva=vales`} className={option} data-testid="studio-new-vouchers">
                  <span aria-hidden="true">{'🧾'}</span>
                  {t('picker.newVouchers')}
                </Link>
              </li>
            </ul>
          </details>
        ) : (
          <p role="status" className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3 text-sm font-semibold text-amber-950">
            {t('picker.tooManyDrafts', { max: maxDrafts })}
          </p>
        )}
      </section>

      <section aria-labelledby="studio-existing" className="flex flex-col gap-3">
        <h2 id="studio-existing" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t(forProfitSchool ? 'picker.existingTitleSchool' : 'picker.existingTitle')}
        </h2>
        {initiatives.length === 0 ? (
          <p className="rounded-xl bg-white p-4 text-ink-soft">{t(forProfitSchool ? 'picker.existingEmptySchool' : 'picker.existingEmpty')}</p>
        ) : (
          <ul className="flex flex-col gap-2" data-testid="studio-existing">
            {ordered.map((item) => (
              <li key={item.id} className="korum-trust-vault flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="flex min-w-0 flex-col">
                  <span className="font-corp font-extrabold text-varsity-navy wrap-anywhere">{item.title}</span>
                  <span className="text-xs text-ink-soft">{`${item.walletEscrowId} · ${t(`format.${item.ticketSubtype === 'VOUCHER' ? 'VOUCHER' : item.format}`)}`}</span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <StatusBadge status={item.status as Status} />
                  <Link href={`${base}?iniciativa=${item.id}`} className="inline-flex min-h-11 min-w-11 items-center justify-center font-bold text-varsity-navy underline underline-offset-4">
                    {t(item.status === 'BUDGETING' ? 'picker.edit' : 'picker.open')}
                    <span className="sr-only">{` ${item.title}`}</span>
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="studio-templates" className="flex flex-col gap-3">
        <div>
          <h2 id="studio-templates" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('picker.templatesTitle')}
          </h2>
          <p className="text-sm text-ink-soft">{t('picker.templatesHint')}</p>
        </div>
        <ul className="mobile-stack grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {templates.map((template) => (
            <li key={template.key} className="korum-notebook-sheet flex flex-col gap-2 p-3" data-testid={`studio-template-${template.key}`}>
              <TemplateArt kind={template.illustration} className="h-auto max-h-32 w-full" />
              <p className="font-joy text-lg font-bold text-varsity-navy">{t(`templates.${templateTextKey(template, vertical)}.name`)}</p>
              <p className="flex-1 text-sm text-ink-soft">{t(`templates.${templateTextKey(template, vertical)}.summary`)}</p>
              {canCreate ? (
                <Link href={`${base}?nueva=${template.format === 'TICKETING' ? 'taquilla' : 'presupuesto'}&plantilla=${template.key}`} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4">
                  {t('picker.useTemplate')}
                  <span className="sr-only">{` ${t(`templates.${templateTextKey(template, vertical)}.name`)}`}</span>
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
