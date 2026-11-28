'use client';

import { useTranslations } from 'next-intl';
import type { ModerationSponsorView } from '@/services/panel/sponsor-moderation-data';

/**
 * Lo que la entidad sabe de un comercio en su bandeja (Sprint 5.16b, decisión 52, `L-040`): su contacto (persona, teléfono, email, dirección y web), para
 * ubicarlo, contactarlo y agradecerle su apoyo; en publicidad, su ventaja para las familias y los datos de la factura que la entidad le emite (razón social,
 * NIF y domicilio fiscal). De un comercio ya cerrado (no admitido o devuelto) no llega el contacto: no se enseña nada de él.
 */

const LINK = 'font-semibold text-sky-800 underline underline-offset-2';

export function SponsorContactDetail({ sponsor }: { sponsor: ModerationSponsorView }) {
  const t = useTranslations('panel.sponsors');
  const advertising = sponsor.mode === 'ADVERTISING';
  return (
    <dl className="grid gap-2 text-sm sm:grid-cols-2" data-testid="sponsor-contact">
      {sponsor.email ? (
        <div>
          <dt className="font-bold text-ink-soft">{t('contact')}</dt>
          <dd className="wrap-anywhere">
            {`${sponsor.contactPerson} · `}
            <a href={`tel:${sponsor.phone.replace(/[^\d+]/g, '')}`} className={LINK}>
              {sponsor.phone}
            </a>
            {' · '}
            <a href={`mailto:${sponsor.email}`} className={LINK}>
              {sponsor.email}
            </a>
          </dd>
        </div>
      ) : null}
      {sponsor.address ? (
        <div>
          <dt className="font-bold text-ink-soft">{t('address')}</dt>
          <dd className="wrap-anywhere">{sponsor.address}</dd>
        </div>
      ) : null}
      {sponsor.website ? (
        <div>
          <dt className="font-bold text-ink-soft">{t('website')}</dt>
          <dd className="wrap-anywhere">
            {/* Siempre http(s) (lo comprueban el servidor y la base de datos): un enlace que no ejecuta nada. */}
            <a href={sponsor.website} target="_blank" rel="noopener noreferrer nofollow" className={LINK}>
              {sponsor.website.replace(/^https?:\/\//, '')}
              <span className="sr-only">{` (${t('newTab')})`}</span>
            </a>
          </dd>
        </div>
      ) : null}
      {advertising ? (
        <div>
          <dt className="font-bold text-ink-soft">{t('promo')}</dt>
          <dd className="wrap-anywhere">{sponsor.promo ? (sponsor.code ? t('promoWithCode', { promo: sponsor.promo, code: sponsor.code }) : sponsor.promo) : t('promoNone')}</dd>
        </div>
      ) : null}
      {sponsor.billing ? (
        <div className="sm:col-span-2" data-testid="sponsor-billing">
          <dt className="font-bold text-ink-soft">{t('billing.label')}</dt>
          <dd className="wrap-anywhere">
            {[sponsor.billing.name, sponsor.billing.taxId ? t('billing.taxId', { taxId: sponsor.billing.taxId }) : null, sponsor.billing.address].filter(Boolean).join(' · ')}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}
