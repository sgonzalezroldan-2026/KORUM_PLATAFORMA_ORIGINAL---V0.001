'use client';

import { Icon } from '@/components/ui/icon';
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
      className="tactile-btn w-fit"
      data-testid="milestone-share"
    >
      <Icon name="share" />
      {label}
    </a>
  );
}
