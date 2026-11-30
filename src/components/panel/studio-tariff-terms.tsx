'use client';

import { useLocale, useTranslations } from 'next-intl';
import { formatBps, formatCents } from '@/core/finance/money';
import { termsTextKind, type TariffTerms } from '@/core/studio/tariff-terms';
import { isLocale } from '@/i18n/routing';

/**
 * Condiciones económicas de la campaña en la confirmación de «Publicar» del Estudio (Sprint 5.18, decisión 87): en euros, lo que se lleva KORUM y la pasarela, con
 * la casilla obligatoria con la que quien firma las acepta. Salen de la misma pizarra que se ve al lado; el servidor las vuelve a calcular y solo publica si
 * coinciden. Las cifras van en `tabular-nums`, como toda zona de dinero.
 *
 * Revisión de experiencia del 5.18: la lista solo lleva lo que suma el total (en presupuesto, comisión, mantenimiento y pasarela; en taquilla y vales, los Gastos de
 * gestión digital con todo vendido y el mantenimiento); lo que no suma (lo que va sin comisión, la gestión de una entrada o compra y la pasarela que esa gestión
 * ya paga) va aparte, en frases. El título y la casilla dicen campaña, evento o venta de vales.
 */
export interface StudioTariffTermsProps {
  terms: TariffTerms;
  accepted: boolean;
  onAcceptedChange: (accepted: boolean) => void;
}

export function StudioTariffTerms({ terms, accepted, onAcceptedChange }: StudioTariffTermsProps) {
  const t = useTranslations('panel.studio.terms');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const money = (cents: number) => formatCents(cents, locale);
  const budget = terms.kind === 'BUDGET';
  const sale = terms.kind === 'VOUCHER' ? 'VOUCHER' : 'EVENT';
  const totals = termsTextKind(terms);
  const rate = formatBps(terms.bracketBps ?? 0, locale);

  const rows: Array<{ key: string; label: string; value: string; strong?: boolean }> = budget
    ? [
        { key: 'commission', label: t('commission', { rate }), value: money(terms.commissionCents) },
        { key: 'maint', label: t('maint'), value: money(terms.maintFeeCents) },
        { key: 'gateway', label: t('gateway'), value: money(terms.gatewayCents) }
      ]
    : [
        { key: 'feeTotal', label: t(`digitalFeeTotal.${totals}`, { units: terms.units ?? 0 }), value: money(terms.commissionCents) },
        { key: 'maint', label: t('maint'), value: money(terms.maintFeeCents) }
      ];
  rows.push({ key: 'total', label: t(budget ? 'total' : `totalSale.${totals}`), value: money(terms.totalRetainedCents), strong: true });

  const notes: Array<{ key: string; text: string }> = [];
  if (budget && terms.exemptUsedCents > 0) notes.push({ key: 'exempt', text: t('exemptNote', { amount: money(terms.exemptUsedCents) }) });
  if (!budget) {
    notes.push({ key: 'fee', text: t(`digitalFeeNote.${sale}`, { amount: money(terms.digitalFeeUnitCents ?? 0) }) });
    notes.push({ key: 'gateway', text: t('gatewayCoveredNote', { amount: money(terms.gatewayCents) }) });
    if (terms.feeMode) notes.push({ key: 'feeMode', text: t(`feeMode.${terms.feeMode}`) });
  }
  if (budget) notes.push({ key: 'overGoal', text: t('overGoal', { rate }) });
  notes.push({ key: 'kept', text: t(`kept.${terms.kind}`) });

  return (
    <section aria-labelledby="studio-terms-title" className="flex flex-col gap-2 rounded-lg bg-white p-3 text-slate-900" data-testid="studio-tariff-terms">
      <h3 id="studio-terms-title" className="font-corp text-sm font-extrabold text-varsity-navy">
        {t(`title.${terms.kind}`)}
      </h3>
      <dl className="flex flex-col gap-1 text-sm">
        {rows.map((row) => (
          <div key={row.key} className={`flex flex-wrap items-baseline justify-between gap-x-3 ${row.strong ? 'border-t border-slate-300 pt-1 font-bold' : ''}`} data-testid={`studio-terms-${row.key}`}>
            <dt className="min-w-0 flex-1">{row.label}</dt>
            <dd className="font-corp tabular-nums">{row.value}</dd>
          </div>
        ))}
      </dl>
      {notes.map((note) => (
        <p key={note.key} className="text-sm text-slate-700" data-testid={`studio-terms-note-${note.key}`}>
          {note.text}
        </p>
      ))}
      <label className="flex min-h-11 items-start gap-3 rounded-lg bg-amber-50 p-2 text-sm font-semibold" data-testid="tariff-acceptance">
        <input type="checkbox" className="korum-check korum-check-start text-varsity-emerald" checked={accepted} onChange={(event) => onAcceptedChange(event.target.checked)} data-testid="tariff-acceptance-check" />
        <span>{t(`accept.${terms.kind}`)}</span>
      </label>
    </section>
  );
}
