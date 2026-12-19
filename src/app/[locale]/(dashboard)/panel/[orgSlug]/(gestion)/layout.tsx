import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { PanelShell } from '@/components/panel/panel-shell';
import { PrivacyChangeBanner } from '@/components/legal/privacy-change-banner';
import { EntityStandingBanner } from '@/components/panel/entity-standing-banner';
import { routing } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { loadPanelOverview } from '@/lib/panel/overview';
import { getPrisma } from '@/lib/prisma';
import { countWaitingFamilyTickets } from '@/repositories/support-inbox.repository';
import { countPendingApprovals } from '@/repositories/sponsor-moderation.repository';
import { loadEntityStandingForPanel } from '@/services/entity/standing-view';

export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * Entorno 2 · panel de la entidad. La guardia se resuelve aquí, antes de enviar nada: sin sesión lleva a `/login`; sin cargo de firmante en
 * esta entidad responde 403; sin el segundo factor en esta sesión lleva a activarlo. La portería (`/porteria`) queda fuera de este grupo:
 * entra con el PIN del evento. Carcasa de la propuesta C (Sprint 5.28, entrega 4): menú lateral desde 1024 px y barra de abajo por debajo
 * (`PanelShell`); los avisos fijos de la entidad van encima del contenido de cada página.
 */
export default async function PanelLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string; orgSlug: string }> }) {
  const { locale, orgSlug } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const [overview, pendingApprovals, pendingSupport, standing] = await Promise.all([
    loadPanelOverview(actor, organization.id),
    countPendingApprovals(getPrisma(), actor, organization.id),
    countWaitingFamilyTickets(getPrisma(), actor, organization.id),
    loadEntityStandingForPanel(getPrisma(), actor, organization.id)
  ]);
  const { organization: org, signers, menu } = overview;

  return (
    <PanelShell
      locale={locale}
      orgSlug={org.slug}
      entityName={organization.name}
      signatureMode={org.signatureMode}
      readySigners={signers.filter((signer) => signer.status === 'ACTIVE').length}
      nav={{ pendingApprovals, pendingSupport, hideExpired: org.hideBudgetSections === true || menu?.expired === false, hideFund: menu?.fund === false }}
    >
      {/* Al imprimir (el cartel del Estudio) solo sale la hoja: los avisos no. */}
      <div className="print:hidden">
        {/* Suspensión por KORUM y baja de la entidad (Sprint 5.10d): aviso fijo con el motivo, lo que se puede hacer y hasta cuándo se descarga, lo primero que se ve. */}
        <EntityStandingBanner locale={locale} slug={organization.slug} standing={standing} />
        {/* Cambio importante de la política de privacidad: 30 días (Sprint 5.10b, decisión 90). */}
        <PrivacyChangeBanner locale={locale} />
      </div>
      <main id="contenido" tabIndex={-1} className="flex-1 outline-none">
        {children}
      </main>
    </PanelShell>
  );
}
