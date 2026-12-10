import { useLocale, useTranslations } from 'next-intl';
import type { BiInitiativeRow } from '@/core/finance/bi-aggregate';
import { formatCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';

type Diagnosis = Pick<BiInitiativeRow, 'status' | 'format' | 'isNegativeReturnAlert' | 'isProfitableSelfBoost' | 'pricingNetCents' | 'missingTo100Cents' | 'netProfitAfterBoostCents' | 'selfBoostCapCents'>;

/**
 * Diagnóstico de rentabilidad de una iniciativa (Regla 02 §10). 🚨 si su neto al 100 % es negativo; 💎 si KORUM gana aportando lo que falta
 * (solo con lo ya cobrado más la comisión y el mantenimiento que se liquidan al completar la meta, sin el fee de patrocinio ya cobrado).
 * «Faltan X…» solo en las que están recaudando: en una vencida, en votación o devuelta no hay Auto-Impulso posible y su neto incluye
 * lo que KORUM conserva de todos modos. Si lo que falta pasa del tope del Auto-Impulso (decisión 81), lo dice en lugar de un retorno que no podría darse; solo en una campaña con presupuesto, la única que lo admite (decisión 33). El 🚨 enseña el neto que lo decide (`pricingNetCents`, sin las deudas por incumplimiento, decisión 196). Siempre lleva texto, no solo color.
 */
export function InitiativeDiagnosis({ row }: { row: Diagnosis }) {
  const t = useTranslations('admin.diagnosis');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const money = (cents: number) => formatCents(cents, locale);

  if (row.isNegativeReturnAlert) {
    return (
      <span className="inline-flex rounded-full border-2 border-red-700 bg-red-100 px-3 py-1 text-sm font-extrabold text-red-950" data-diagnosis="negative">
        {t('negative', { net: money(row.pricingNetCents) })}
      </span>
    );
  }
  if (row.isProfitableSelfBoost) {
    return (
      <span className="inline-flex rounded-full border-2 border-varsity-emerald bg-emerald-100 px-3 py-1 text-sm font-extrabold text-emerald-950" data-diagnosis="boost">
        {t('boost', { missing: money(row.missingTo100Cents), profit: money(row.netProfitAfterBoostCents) })}
      </span>
    );
  }
  if (row.missingTo100Cents === 0) return <span className="text-sm font-bold text-varsity-emerald">{t('complete')}</span>;
  if (row.status !== 'FUNDRAISING') return null;
  if (row.format === 'BUDGET' && row.missingTo100Cents > row.selfBoostCapCents) return <span className="text-sm text-ink-soft">{t('missingOverCap', { missing: money(row.missingTo100Cents), noRoom: String(row.selfBoostCapCents <= 0), cap: money(row.selfBoostCapCents) })}</span>;
  return <span className="text-sm text-ink-soft">{t('missing', { missing: money(row.missingTo100Cents), sign: row.netProfitAfterBoostCents > 0 ? 'gain' : row.netProfitAfterBoostCents < 0 ? 'loss' : 'flat', profit: money(Math.abs(row.netProfitAfterBoostCents)) })}</span>;
}
