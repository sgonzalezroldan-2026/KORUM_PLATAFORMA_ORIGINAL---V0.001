import clsx from 'clsx';
import type { ReactNode } from 'react';

/** Botón secundario sobre el bloque marino: borde claro, texto blanco (propuesta C). */
export const ON_DARK_OUTLINE =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--radius-control)] border-[1.5px] border-white/45 px-3.5 py-1.5 text-sm font-extrabold text-white hover:bg-white/10';

/** Enlace de texto sobre el bloque marino. */
export const ON_DARK_LINK = 'inline-flex min-h-11 items-center gap-2 font-bold text-white underline underline-offset-4 hover:text-varsity-gold';

/**
 * Cabecera de las páginas del portal de la entidad (Ideas, Logros, Comercios y Ayuda; propuesta C, Sprint 5.28): bloque marino a sangre en el móvil, con
 * la etiqueta en oro, el título como único `h1` de la página, su introducción, las acciones a la derecha y el doble filete dorado debajo. El título va
 * en Plus Jakarta; solo una página de celebración (los logros) lo lleva en Fredoka (`celebrate`). Sin hooks: sirve en componentes de servidor y de cliente.
 */
export function PortalPageHeader({
  id,
  titleId,
  badge,
  title,
  titleLang,
  celebrate = false,
  actions,
  children
}: {
  id?: string;
  titleId: string;
  badge: string;
  title: string;
  /** Idioma del título si lleva el nombre de la entidad en otro idioma. */
  titleLang?: string;
  celebrate?: boolean;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={titleId} className="-mx-4 -mt-6 bg-varsity-navy px-4 pt-6 pb-5 text-white md:mx-0 md:mt-0 md:rounded-[var(--radius-card)] md:px-8 md:pt-7">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-2xl space-y-2">
          <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">{badge}</p>
          <h1 id={titleId} lang={titleLang} className={clsx('leading-tight wrap-anywhere', celebrate ? 'font-joy text-[1.75rem] font-semibold' : 'font-corp text-2xl font-extrabold')}>
            {title}
          </h1>
          {children ? <div className="space-y-2 text-slate-200">{children}</div> : null}
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      <div aria-hidden="true" className="korum-gold-rule mt-5" />
    </section>
  );
}
