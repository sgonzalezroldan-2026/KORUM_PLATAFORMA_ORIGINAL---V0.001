import { KorumLogo } from '@/components/brand/korum-logo';
import { Icon } from '@/components/ui/icon';
import { LanguageMenu } from '@/components/ui/language-menu';
import { AccountLink } from '@/components/layout/account-link';
import { Link } from '@/i18n/navigation';

/**
 * Cabecera global del Entorno 1 en una sola fila (propuesta C, Sprint 5.28; R-47): el logotipo de KORUM sobre marino oscuro, el idioma desplegable y el
 * acceso (o «Mi cuenta» si ya se ha entrado). Va por encima de la portada de la entidad, que lleva su propio nombre como único `h1`. El acceso vuelve a
 * la misma comunidad (`next` solo admite rutas internas). El idioma sigue además con sus tres botones en el pie (Regla 03 §7).
 */
export function PortalHeader({ orgSlug }: { orgSlug: string }) {
  return (
    <header className="bg-varsity-navy-deep text-white print:hidden">
      <div className="mx-auto flex min-h-15 w-full max-w-6xl items-center justify-between gap-2 px-3 sm:px-4">
        <Link href="/" className="inline-flex min-h-11 min-w-11 shrink-0 items-center rounded-lg">
          {/* El nombre «KORUM» solo cuando cabe junto al idioma y el acceso: a 320 px en catalán («El meu compte») la fila va justa. */}
          <KorumLogo size={36} tone="dark" className="shrink-0 max-[399px]:hidden" />
          <KorumLogo size={36} markOnly className="shrink-0 min-[400px]:hidden" />
        </Link>
        <div className="flex min-w-0 items-center gap-1.5">
          <LanguageMenu />
          <AccountLink
            loginHref={`/login?next=${encodeURIComponent(`/${orgSlug}`)}`}
            icon={<Icon name="user" size={18} className="max-[379px]:hidden" />}
            className="inline-flex min-h-11 min-w-11 items-center gap-2 whitespace-nowrap rounded-[var(--radius-control)] border-[1.5px] border-white/45 px-3 text-sm font-extrabold text-white hover:bg-white/10 max-[379px]:px-2"
          />
        </div>
      </div>
    </header>
  );
}
