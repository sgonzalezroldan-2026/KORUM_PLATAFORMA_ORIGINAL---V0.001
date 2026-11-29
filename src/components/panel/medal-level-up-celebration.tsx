import { getTranslations } from 'next-intl/server';
import { formatCents } from '@/core/finance/money';
import type { Locale } from '@/i18n/routing';
import { VisibleConfetti } from './visible-confetti';

/**
 * Celebración de una medalla nueva (Sprint 5.18a, EXPERIENCIA_DE_PRODUCTO §6): durante 30 días desde que la entidad sube de nivel, el cuadro de mandos lo dice
 * con confeti breve (solo con movimiento permitido) y una pegatina, cuántas campañas lo han hecho posible este curso y la beca sin comisión que tiene ahora para
 * sus próximas campañas. Lo decide quien llama (`isMedalCelebrationActive`). El kit para presumir de ella está justo debajo. El confeti cae cuando el mensaje
 * entra en pantalla (`VisibleConfetti`). Si la subida fue al final del curso anterior, el contador del curso ya está a 0: entonces no se dice una cifra.
 */
export async function MedalLevelUpCelebration({
  locale,
  rank,
  tierName,
  icon,
  campaigns,
  grantAvailableCents
}: {
  locale: Locale;
  rank: number;
  tierName: string;
  icon: string;
  campaigns: number;
  grantAvailableCents: number;
}) {
  const t = await getTranslations({ locale, namespace: 'panel.medals.levelUp' });
  return (
    <section aria-labelledby="medal-level-up-title" className="korum-paper-dots flex flex-col items-start gap-3 rounded-3xl border-2 border-varsity-gold p-5 sm:p-6" data-testid="medal-level-up" data-rank={rank}>
      <h2 id="medal-level-up-title" className="die-cut-sticker korum-sticker-pop font-joy text-xl font-bold text-varsity-navy sm:text-2xl">
        <span aria-hidden="true">{`${icon} `}</span>
        {t('title', { tier: tierName })}
      </h2>
      <p className="max-w-3xl font-semibold text-ink">{campaigns > 0 ? t('body', { campaigns }) : t('bodyNoCount')}</p>
      <p className="max-w-3xl text-ink-soft">
        {grantAvailableCents > 0
          ? t.rich('grant', { amount: formatCents(grantAvailableCents, locale), strong: (chunks) => <strong className="font-corp font-extrabold tabular-nums text-varsity-emerald">{chunks}</strong> })
          : t('kit')}
      </p>
      <VisibleConfetti />
    </section>
  );
}
