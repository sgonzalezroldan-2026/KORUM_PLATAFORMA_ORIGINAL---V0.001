import { getTranslations } from 'next-intl/server';
import type { Locale } from '@/i18n/routing';

/**
 * Avisos de tarifas del Estudio (Sprint 5.18, decisión 87), encima de la pizarra:
 *
 * - `changed`: las tarifas de la entidad cambiaron después de guardar este borrador. La pizarra ya está calculada con las nuevas; quien firma lo ve antes de
 *   aceptar las condiciones.
 * - `kept`: la campaña ya está publicada y conserva hasta el final las condiciones que se aceptaron ese día, aunque KORUM cambie sus tarifas.
 */
export async function StudioTariffNotice({ kind, at, locale, sale = 'BUDGET' }: { kind: 'changed' | 'kept'; at: Date; locale: Locale; sale?: 'BUDGET' | 'EVENT' | 'VOUCHER' }) {
  const t = await getTranslations({ locale, namespace: 'panel.studio.tariffNotice' });
  // Solo el día: «a las 1:30» no se construye bien en castellano y catalán, y la hora no aporta nada aquí (revisión de experiencia del 5.18).
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(at);
  return (
    <p role="status" className={`rounded-xl p-3 text-sm font-semibold ${kind === 'changed' ? 'bg-amber-100 text-amber-950' : 'bg-emerald-50 text-emerald-950'}`} data-testid={`studio-tariff-${kind}`}>
      {t(kind === 'kept' ? `kept.${sale}` : kind, { date })}
    </p>
  );
}
