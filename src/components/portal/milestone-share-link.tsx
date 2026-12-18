'use client';

import { trackMilestoneShare } from '@/lib/measure/track';

/**
 * «Compartir este logro» (Sprint 5.27b, decisión 269): abre WhatsApp con el mensaje ya escrito (`wa.me`; nunca se envía nada solo) y suma uno al contador de la entidad. El contador no
 * sabe quién pulsó ni qué hito se compartió. El enlace funciona igual sin JavaScript.
 */
export function MilestoneShareLink({ href, orgSlug, label }: { href: string; orgSlug: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => trackMilestoneShare(orgSlug)}
      className="inline-flex min-h-11 w-fit items-center gap-2 rounded-xl border-2 border-varsity-navy bg-white px-4 text-sm font-bold text-varsity-navy"
      data-testid="milestone-share"
    >
      <span aria-hidden="true">{'📲'}</span>
      {label}
    </a>
  );
}
