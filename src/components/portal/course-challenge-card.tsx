'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { isFinalStretch, summarizeChallenge, type CourseChallengeLine } from '@/core/public/course-challenge';
import { Icon } from '@/components/ui/icon';
import { ProgressBar } from './progress-bar';

type Unit = 'SCHOOL' | 'SPORTS_CLUB' | 'CULTURAL';

interface CourseChallengeCardProps {
  lines: CourseChallengeLine[];
  rewardText: string | null;
  target: number;
  vertical: string;
  closed?: boolean;
  /** Identificador del grupo con el que se llegó (`?grupo=`): se abre ya, si existe. El texto de la URL nunca se dibuja, solo se compara. */
  initialGroup?: string | null;
}

/**
 * Reto colectivo por curso, equipo o grupo, **solo en positivo** (Regla 03 §6; decisiones 266 y 267, Sprint 5.27a). De entrada, una sola línea de toda la comunidad
 * y cuántos grupos ya desbloquearon su premio (sin decir cuáles); las cifras de un grupo solo se ven si la persona lo elige («Mira cómo va tu curso») o llega con
 * el enlace de ese grupo, y **nunca dos a la vez**: solo el grupo elegido se dibuja (las cifras de todos viajan con la página, como siempre: no son datos privados, pero la tarjeta no las enseña). La elección no se guarda ni se envía a ningún sitio. El orden del
 * desplegable es el de la entidad, no el de avance. Cuenta aportaciones con grupo (una por pago), no familias distintas.
 *
 * Con la iniciativa ya cerrada (no admite aportaciones) no invita a aportar: el título y la explicación van en pasado, el aviso vacío dice que el reto terminó,
 * cada grupo va en pasado y de los que no llegaron no se dice cuánto les faltó, ni con texto ni con su barra (N119).
 */
export function CourseChallengeCard({ lines, rewardText, target, vertical, closed = false, initialGroup = null }: CourseChallengeCardProps) {
  const t = useTranslations('portal.detail.challenge');
  const selectId = useId();
  const unit: Unit = vertical === 'SPORTS_CLUB' || vertical === 'CULTURAL' ? vertical : 'SCHOOL';
  const [chosen, setChosen] = useState<string>(() => (initialGroup && lines.some((line) => line.slug === initialGroup) ? initialGroup : ''));
  const summary = summarizeChallenge(lines);
  const names = { unit: t(`unit.${unit}`), unitPlural: t(`unitPlural.${unit}`) };
  const selected = lines.find((line) => line.slug === chosen) ?? null;

  return (
    <section aria-labelledby="challenge-heading" className="korum-card korum-card-accent space-y-3" data-testid="course-challenge">
      <h2 id="challenge-heading" className="flex items-start gap-2.5 font-corp text-lg leading-snug font-extrabold text-varsity-navy">
        <Icon name="trophy" size={22} className="mt-0.5 text-amber-800" />
        <span>{rewardText ? t(closed ? 'headingClosed' : 'heading', { reward: rewardText }) : t('headingNoReward')}</span>
      </h2>
      <p className="text-sm leading-relaxed text-ink-soft">{t(closed ? 'introClosed' : 'intro', { unit: names.unit, target })}</p>
      {summary.groupsWithPoints === 0 ? (
        <p className="rounded-xl bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="challenge-empty">
          {closed ? t('emptyClosed') : t('empty', { unit: names.unit })}
        </p>
      ) : (
        <>
          <div className="space-y-1" data-testid="challenge-community">
            <p className="rounded-[var(--radius-control)] bg-varsity-navy px-3.5 py-3 font-extrabold text-white tabular-nums">{t(closed ? 'communityClosed' : 'community', { count: summary.total, groups: summary.groupsWithPoints, ...names })}</p>
            <p className="text-xs text-ink-soft">{t('communityNote', { unit: names.unit })}</p>
            {summary.reachedGroups > 0 ? <p className="text-sm font-semibold text-emerald-900">{t(closed ? 'reachedGroupsClosed' : 'reachedGroups', { count: summary.reachedGroups, ...names })}</p> : null}
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={selectId} className="text-sm font-bold text-varsity-navy">
              {t('pickLabel', { unit: names.unit })}
            </label>
            <select id={selectId} value={chosen} onChange={(event) => setChosen(event.target.value)} className="min-h-12 w-full max-w-sm rounded-[var(--radius-control)] border-[1.5px] border-varsity-navy bg-white px-3 text-base text-ink" data-testid="challenge-select">
              <option value="">{t('pickPlaceholder', { unit: names.unit })}</option>
              {lines.map((line) => (
                <option key={line.slug} value={line.slug}>
                  {line.groupName}
                </option>
              ))}
            </select>
          </div>
          {/* El resultado se anuncia al elegir; al llegar ya con un grupo abierto no hay nada que anunciar. */}
          <div aria-live="polite" data-testid="challenge-group">
            {selected ? <GroupResult line={selected} rewardText={rewardText} closed={closed} /> : null}
          </div>
        </>
      )}
    </section>
  );
}

function GroupResult({ line, rewardText, closed }: { line: CourseChallengeLine; rewardText: string | null; closed: boolean }) {
  const t = useTranslations('portal.detail.challenge');
  const finalStretch = isFinalStretch(line.missing, line.target);
  const missingKey = finalStretch ? 'missingFinal' : rewardText ? 'missingReward' : 'missingNoReward';

  if (line.familiesCount === 0) {
    return (
      <p className="rounded-xl bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-group={line.slug}>
        {closed ? t('groupEmptyClosed', { group: line.groupName }) : t('groupEmpty', { group: line.groupName })}
      </p>
    );
  }
  return (
    <div className="space-y-1 pt-1" data-group={line.slug}>
      <p className="text-sm font-bold text-varsity-navy">{closed ? t('lineClosed', { group: line.groupName, count: line.familiesCount }) : t('line', { group: line.groupName, count: line.familiesCount, target: line.target })}</p>
      {closed && !line.reached ? null : <ProgressBar pct={line.pct} label={t('progress', { group: line.groupName })} />}
      {line.reached ? <p className="text-sm font-semibold text-emerald-900">{t('reached')}</p> : closed ? null : <p className="text-sm font-semibold text-amber-900">{t(missingKey, { missing: line.missing, reward: rewardText ?? '' })}</p>}
    </div>
  );
}
