import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { ConsoleConfidentialityGate } from '@/components/admin/console-confidentiality-gate';
import { CONSOLE_CONFIDENTIALITY_VERSION } from '@/core/admin/console-confidentiality';
import { redirect } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requireSuperadminAccess } from '@/lib/auth/guards';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'admin.confidentiality' });
  return { title: t('title'), robots: { index: false, follow: false } };
}

/**
 * Compromiso de confidencialidad de la consola (decisión 94, `L-059`): la única página de `/admin` que se abre sin haberlo aceptado. No carga ningún dato de la
 * plataforma. Con el compromiso ya aceptado, lleva a la portada de la consola.
 */
export default async function ConsoleConfidentialityPage({ params }: { params: Promise<{ locale: Locale }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { confidentialityAccepted } = await requireSuperadminAccess(locale, true);
  if (confidentialityAccepted) redirect({ href: '/admin', locale });
  return <ConsoleConfidentialityGate version={CONSOLE_CONFIDENTIALITY_VERSION} />;
}
