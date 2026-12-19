'use client';

import { useTranslations } from 'next-intl';
import { ShareButton } from '@/components/portal/share-button';
import type { ShareGroup } from '@/components/portal/share-modal';
import { buildShareUrl, whatsappShareUrl } from '@/core/public/whatsapp';
import { trackStep } from '@/lib/measure/track';
import { Icon } from '@/components/ui/icon';

export interface ResultShareProps {
  /** La iniciativa que se comparte: cada pulsación suma uno a su contador de compartidos (Sprint 5.26). */
  initiativeId: number;
  title: string;
  entityName: string;
  /** URL absoluta y canónica de la ficha. */
  url: string;
  groups: ShareGroup[];
  kind: 'DONATION' | 'TICKET' | 'VOUCHER';
  pct: number;
  /** El curso, equipo o grupo con el que aportó, si el reto está activo: su avance, en positivo. */
  course: { name: string; slug: string; families: number; target: number; reward: string | null } | null;
}

/**
 * Tras pagar (Sprint 5.25a, R-05): el botón principal abre WhatsApp con el mensaje ya escrito y, si aportó con su curso, celebra el reto de ese curso **en
 * positivo** («A 3º de Primaria solo le faltan 2 familias…»), sin nombres ni comparaciones con otros cursos (Regla 03 §6). El enlace lleva el curso para que la
 * tarjeta de WhatsApp sea la suya. Debajo, las demás formas de compartir. La persona decide si lo envía y a quién: nada sale solo.
 */
export function ResultShare({ initiativeId, title, entityName, url, groups, kind, pct, course }: ResultShareProps) {
  const t = useTranslations('portal.result.confirmed.whatsapp');
  const link = course ? buildShareUrl(url, course.slug) : url;
  // Como la pegatina del reto de la página: un objetivo de 0 cuenta como 1 familia.
  const target = course ? Math.max(1, course.target) : 0;
  const missing = course ? Math.max(0, target - course.families) : 0;
  const message =
    kind === 'TICKET'
      ? t('tickets', { title, entity: entityName })
      : kind === 'VOUCHER'
        ? t('vouchers', { title, entity: entityName })
        : course
          ? missing === 0
            ? t('courseReached', { title, entity: entityName, group: course.name })
            : course.reward
              ? t('courseReward', { title, entity: entityName, group: course.name, count: missing, reward: course.reward })
              : t('course', { title, entity: entityName, group: course.name, count: missing })
          : t('donation', { title, entity: entityName, pct });

  return (
    <div className="space-y-3 rounded-2xl bg-patio-cream p-4" data-testid="result-share">
      <p className="font-semibold text-ink">{t('intro')}</p>
      <a
        href={whatsappShareUrl(message, link)}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => trackStep('share', initiativeId, { name: 'share_click', path: new URL(url).pathname })}
        className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-[var(--radius-control)] bg-[#0f7a40] px-4 text-base font-extrabold text-white hover:bg-[#0b6434]"
        data-testid="result-whatsapp"
      >
        <Icon name="message" size={20} />
        {t('cta')}
      </a>
      <p className="rounded-[var(--radius-control)] border border-varsity-line bg-white p-3 text-left text-sm italic text-ink wrap-anywhere" data-testid="result-whatsapp-preview">
        <span className="sr-only">{`${t('previewLabel')}: `}</span>
        {message}
      </p>
      <div className="flex justify-center">
        <ShareButton target={{ title, entityName, url, groups, initiativeId }} label={t('more')} />
      </div>
    </div>
  );
}
