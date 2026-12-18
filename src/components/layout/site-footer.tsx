import { useTranslations } from 'next-intl';
import { KorumLogo } from '@/components/brand/korum-logo';
import { LanguageSwitcher } from '@/components/ui/language-switcher';
import { Link } from '@/i18n/navigation';
import { ACCESSIBILITY_PATH, PILLAR_PAGES } from '@/lib/seo/marketing-routes';
import { legalPathOf, type LegalDocument } from '@/core/legal/legal-catalog';

/** Textos legales del pie (Sprint 5.10a): los que lee cualquier persona. Las condiciones de cada servicio y el contrato de encargo se enlazan desde ellos y desde donde se aceptan. */
const FOOTER_LEGAL: readonly LegalDocument[] = ['aviso-legal', 'terminos', 'privacidad', 'cookies'];

/** Pie del Entorno 0: todas las páginas, los textos legales, el selector de idioma y la aclaración de quién es KORUM y quién gestiona el dinero (Regla 03 §4). */
export function SiteFooter() {
  const t = useTranslations('nav');
  const common = useTranslations('common');
  const brand = useTranslations('brand');
  const groups = [
    { id: 'audience', title: t('footerAudiences') },
    { id: 'info', title: t('footerInfo') }
  ] as const;

  return (
    <footer className="border-t-[3px] border-varsity-navy bg-varsity-sand print:hidden">
      {/* Pie claro de la propuesta C (Sprint 5.28): la página termina sin un bloque oscuro largo. Dos columnas de enlaces desde 360 px, como en el dibujo aprobado. */}
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <KorumLogo size={40} />
          <LanguageSwitcher label={t('footerLanguage')} />
        </div>
        <p className="-mt-3 text-ink-soft">{brand('tagline')}</p>
        <div className="grid grid-cols-1 gap-x-6 gap-y-4 min-[360px]:grid-cols-2 lg:grid-cols-3">
          {groups.map((group) => (
            <nav key={group.id} aria-label={group.title}>
              <p className="font-corp text-sm font-extrabold text-varsity-navy">{group.title}</p>
              <ul className="mt-1 flex flex-col">
                {PILLAR_PAGES.filter((page) => page.group === group.id).map((page) => (
                  <li key={page.key}>
                    <Link href={page.path} className="inline-flex min-h-11 min-w-11 items-center rounded-lg underline-offset-4 hover:underline">
                      {t(`pages.${page.key}`)}
                    </Link>
                  </li>
                ))}
                {group.id === 'info' ? (
                  <li>
                    <Link href={ACCESSIBILITY_PATH} className="inline-flex min-h-11 min-w-11 items-center rounded-lg underline-offset-4 hover:underline">
                      {t('pages.accesibilidad')}
                    </Link>
                  </li>
                ) : null}
              </ul>
            </nav>
          ))}
          <nav aria-label={t('footerLegal')} data-testid="footer-legal" className="min-[360px]:col-span-2 lg:col-span-1">
            <p className="font-corp text-sm font-extrabold text-varsity-navy">{t('footerLegal')}</p>
            <ul className="mt-1 flex flex-wrap gap-x-4 lg:flex-col">
              {FOOTER_LEGAL.map((document) => (
                <li key={document}>
                  <Link href={legalPathOf(document)} className="inline-flex min-h-11 min-w-11 items-center rounded-lg underline-offset-4 hover:underline">
                    {t(`legal.${document}`)}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
        <p className="border-t border-varsity-line pt-4 text-sm text-ink-soft">{common('footerNote')}</p>
      </div>
    </footer>
  );
}
