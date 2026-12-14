'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { removeImageByKorumAction } from '@/app/[locale]/(superadmin)/admin/entidades/[orgId]/image-actions';
import { IMAGE_REMOVAL_REASONS, type ImageRemovalReason } from '@/core/support/support-text';
import { useToast } from '@/components/ui/toast-provider';
import { useRouter } from '@/i18n/navigation';
import type { EntityImage } from '@/services/admin/entity-images.service';
import { FIELD, OUTLINE, PRIMARY } from './entity-action';
import { ReauthLink } from './reauth-link';
import { focusLater } from './rules-action';

/**
 * Las imágenes públicas de la entidad y «Retirar» (Sprint 5.24a, `L-008`): con un motivo de la lista y confirmación, porque la entidad tendrá que volver a subirla.
 */
export function OrgImages({ organizationId, images }: { organizationId: string; images: EntityImage[] }) {
  const t = useTranslations('admin.org360.images');
  // El contenedor sigue al retirar la última: ahí va el foco.
  return (
    <div id="imagenes-lista" tabIndex={-1}>
      {images.length === 0 ? (
        <p className="text-ink-soft">{t('none')}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {images.map((image) => (
            <ImageRow key={image.fileId} organizationId={organizationId} image={image} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ImageRow({ organizationId, image }: { organizationId: string; image: EntityImage }) {
  const t = useTranslations('admin.org360.images');
  const router = useRouter();
  const { toast } = useToast();
  const [pending, startTransition] = useTransition();
  const [reason, setReason] = useState<ImageRemovalReason | ''>('');
  const [status, setStatus] = useState<'INVALID_INPUT' | 'NOT_FOUND' | 'REAUTH_REQUIRED' | 'FAILED' | null>(null);
  const id = useId();
  const label = image.name ? t('named', { kind: t(`kinds.${image.kind}`), name: image.name }) : t(`kinds.${image.kind}`);

  const remove = (event: React.FormEvent) => {
    event.preventDefault();
    if (reason === '') return;
    startTransition(async () => {
      setStatus(null);
      try {
        const result = await removeImageByKorumAction({ organizationId, kind: image.kind, refId: image.refId, fileId: image.fileId, reason });
        if (result.status === 'DONE') {
          toast({ tone: 'success', title: t('done') });
          router.refresh();
          focusLater('imagenes-lista');
        } else setStatus(result.status);
      } catch {
        setStatus('FAILED');
      }
    });
  };

  return (
    <li className="flex flex-col gap-2 rounded-xl border-2 border-varsity-navy/15 p-3" data-testid={`entity-image-${image.kind}`}>
      <p id={`${id}-name`} className="wrap-break-word font-bold text-varsity-navy">
        {label}
      </p>
      {image.visible ? (
        <a href={`/api/files/public/${image.fileId}`} target="_blank" rel="noopener noreferrer" aria-describedby={`${id}-name`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline">
          {t('view')}
          <span className="sr-only">{t('newTab')}</span>
        </a>
      ) : (
        <p className="text-sm text-ink-soft">{t('notPublicYet')}</p>
      )}
      <form onSubmit={remove} className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-reason`} className="text-sm font-semibold text-ink-soft">
            {t('reasonLabel')}
          </label>
          <select id={`${id}-reason`} aria-describedby={`${id}-name`} value={reason} onChange={(event) => setReason(event.target.value as ImageRemovalReason | '')} className={`${FIELD} sm:w-80`}>
            <option value="">{t('reasonChoose')}</option>
            {IMAGE_REMOVAL_REASONS.map((value) => (
              <option key={value} value={value}>
                {t(`reasons.${value}`)}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" aria-describedby={`${id}-name`} disabled={pending || reason === ''} className={reason === '' ? OUTLINE : PRIMARY} data-testid={`entity-image-remove-${image.kind}`}>
          {t('remove', { kind: t(`kinds.${image.kind}`) })}
        </button>
      </form>
      {status ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t(`error.${status}`)}
          {status === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <ReauthLink next={`/admin/entidades/${organizationId}#imagenes`}>{t('reauthLink')}</ReauthLink>
            </>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}
