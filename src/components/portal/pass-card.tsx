import type { ReactNode } from 'react';
import { Icon } from '@/components/ui/icon';

/**
 * Pase de una entrada o de unos vales (propuesta C, Sprint 5.28): cabecera marino con lo que es (el único `h1`), la iniciativa y la entidad, el doble filete
 * dorado y, debajo, el cuerpo blanco con el QR. Al imprimir, la cabecera pasa a blanco con texto marino: los navegadores no imprimen los fondos por defecto y el
 * texto blanco desaparecería. Sin hooks: sirve en la página del pase, que es de servidor.
 */
export function PassCard({ icon, heading, title, meta, testId, children }: { icon: 'ticket' | 'receipt'; heading: string; title: string; meta: string; testId?: string; children: ReactNode }) {
  return (
    <section aria-labelledby="pass-title" className="korum-trust-vault mx-auto max-w-md overflow-hidden border-t-0! text-center" data-testid={testId}>
      <div className="space-y-1.5 bg-varsity-navy px-6 pt-5 pb-4 text-white print:bg-white print:text-varsity-navy">
        <h1 id="pass-title" className="flex items-center justify-center gap-2 text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold print:text-varsity-navy">
          <Icon name={icon} size={16} />
          {heading}
        </h1>
        <p className="font-corp text-xl leading-snug font-extrabold wrap-anywhere">{title}</p>
        <p className="text-sm text-slate-300 print:text-ink">{meta}</p>
      </div>
      <div aria-hidden="true" className="korum-gold-rule" />
      <div className="space-y-4 p-6">{children}</div>
    </section>
  );
}
