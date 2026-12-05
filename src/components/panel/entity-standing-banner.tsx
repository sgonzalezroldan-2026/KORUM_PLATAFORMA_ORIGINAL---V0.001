import { getFormatter, getTranslations } from 'next-intl/server';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import type { EntityStandingView } from '@/services/entity/standing-view';

/**
 * Aviso fijo del panel con la situación de la entidad (Sprint 5.10d; condiciones para entidades §15):
 *
 * - **Suspensión** (de toda la entidad o de una campaña): el motivo, los hechos que escribió KORUM, el plazo para corregirlo, qué no se puede hacer mientras dure,
 *   lo que sí (las excepciones de §15.2) y cómo pedir la revisión (el formulario de ayuda del panel).
 * - **Deuda vencida** (Sprint 5.20c2, decisión 206): se puede pagar desde Liquidaciones, también suspendida, y, si KORUM no ha anunciado el cierre, la
 *   suspensión se levanta sola en cuanto no queda ninguna deuda vencida sin pagar.
 * - **Baja o cierre:** en qué fase está, hasta cuándo se descargan los datos y dónde está cada cosa (registro de actividad, expedientes, Modelo 182 y facturas).
 *
 * Componente de servidor: los textos se traducen aquí y no guarda nada en el navegador. El estado no se dice solo con color: cada aviso tiene su titular.
 */
export async function EntityStandingBanner({ locale, slug, standing }: { locale: Locale; slug: string; standing: EntityStandingView }) {
  if (standing.suspensions.length === 0 && !standing.exit) return null;
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.standing' }), getFormatter({ locale })]);
  const date = (value: Date) => format.dateTime(value, { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const link = 'inline-flex min-h-11 items-center font-semibold underline underline-offset-4';

  return (
    <div className="flex flex-col" data-testid="entity-standing">
      {standing.suspensions.map((suspension) => {
        const brief = suspension.initiative !== null && standing.entitySuspension !== null;
        return (
        <aside key={suspension.id} aria-labelledby={`suspension-${suspension.id}-title`} className="border-b-2 border-red-800/40 bg-red-50 py-3 text-red-950" data-testid="suspension-banner" data-scope={suspension.initiative ? 'INITIATIVE' : 'ENTITY'}>
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4">
            <p id={`suspension-${suspension.id}-title`} className="font-corp text-lg font-extrabold">
              <span aria-hidden="true">{'⛔ '}</span>
              {suspension.initiative ? t('suspension.titleInitiative', { initiative: suspension.initiative.title }) : t('suspension.titleEntity')}
            </p>
            <p>
              <span className="font-semibold">{t('suspension.reasonLabel')}</span> {t(`reasons.${suspension.reason}`)}
            </p>
            <div>
              <p className="font-semibold">{t('suspension.factsLabel')}</p>
              <p className="wrap-break-word whitespace-pre-line">{suspension.facts}</p>
            </div>
            {suspension.correctionDeadline ? <p>{t('suspension.deadline', { date: date(suspension.correctionDeadline) })}</p> : null}
            {suspension.reason === 'OVERDUE_DEBT' ? (
              <p data-testid="suspension-debt">
                {t(standing.hasOverdueDebt && !(standing.exit && standing.exit.origin !== 'ENTITY') ? 'suspension.debtLifts' : 'suspension.debtPay')}{' '}
                <Link href={`/panel/${slug}/liquidaciones#deudas`} className={`${link} text-red-950`} data-testid="suspension-debt-link">
                  {t('suspension.debtLink')}
                </Link>
              </p>
            ) : null}
            {brief ? null : (
              <>
                <p>{t(suspension.initiative ? 'suspension.limitsInitiative' : 'suspension.limitsEntity')}</p>
                <p>{t('suspension.allowed')}</p>
                {suspension.initiative ? null : <p>{t('suspension.money')}</p>}
                {suspension.hidesPublic ? <p>{t('suspension.hidden')}</p> : <p>{t('suspension.visible')}</p>}
                <Link href={`/panel/${slug}/soporte`} className={`${link} self-start text-red-950`}>
                  {t('suspension.review')}
                </Link>
              </>
            )}
          </div>
        </aside>
        );
      })}
      {standing.exit ? (
        <aside aria-labelledby="exit-title" className="border-b-2 border-varsity-navy/30 bg-varsity-navy/5 py-3 text-varsity-navy" data-testid="exit-banner" data-status={standing.exit.status} data-origin={standing.exit.origin}>
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4">
            <p id="exit-title" className="font-corp text-lg font-extrabold">
              {t(standing.exit.origin === 'ENTITY' ? 'exit.titleEntity' : 'exit.titleClosure')}
            </p>
            {standing.exit.status === 'NOTICE' && standing.exit.closureEffectiveAt ? <p>{t('exit.notice', { date: date(standing.exit.closureEffectiveAt) })}</p> : null}
            {standing.exit.status === 'WINDING_DOWN' ? <p>{t('exit.windingDown')}</p> : null}
            {standing.exit.status === 'DOWNLOAD_WINDOW' && standing.exit.downloadEndsAt ? <p className="font-semibold">{t('exit.download', { date: date(standing.exit.downloadEndsAt) })}</p> : null}
            <p>{t('exit.whatToDownload')}</p>
            <ul className="flex flex-wrap gap-x-4">
              <li>
                <Link href={`/panel/${slug}/auditoria`} className={link}>
                  {t('exit.links.audit')}
                </Link>
              </li>
              <li>
                <Link href={`/panel/${slug}/liquidaciones`} className={link}>
                  {t('exit.links.payouts')}
                </Link>
              </li>
              <li>
                <Link href={`/panel/${slug}#modelo-182`} className={link}>
                  {t('exit.links.model182')}
                </Link>
              </li>
            </ul>
            {standing.exit.cancellable ? (
              <Link href={`/panel/${slug}/ajustes#baja`} className={`${link} self-start`}>
                {t('exit.cancelLink')}
              </Link>
            ) : null}
          </div>
        </aside>
      ) : null}
    </div>
  );
}
