import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { InvitationForm } from '@/components/auth/invitation-form';
import { AccountFirstLayer } from '@/components/legal/account-first-layer';
import { routing } from '@/i18n/routing';

/**
 * Lee de la base los datos de la empresa de la primera capa (ajuste `platform.company` de la consola): se compone en cada visita, como el alta. Prerenderizada,
 * la compilación necesitaría la base (y fallaba en el CI, que compila con la base vacía) y un cambio en la consola no se vería hasta la siguiente compilación.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: 'auth.invitation' });
  // `no-referrer`: si alguien pulsa un enlace de esta página, el destino no recibe ni la ruta.
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

export default async function InvitationPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'auth.invitation' });

  return (
    <div className="mx-auto flex max-w-md flex-col gap-6 px-4 py-10">
      <section aria-labelledby="invitation-title" className="korum-trust-vault flex flex-col gap-4 p-6">
        <h1 id="invitation-title" className="font-corp text-3xl font-extrabold text-varsity-navy">
          {t('title')}
        </h1>
        {/* Al aceptar la invitación se crea la cuenta: misma primera capa que al entrar por primera vez (primeras capas §11), salvo para el Super-Admin. */}
        <InvitationForm firstLayer={<AccountFirstLayer locale={locale} testId="invitation-first-layer" />} firstLayerExisting={<AccountFirstLayer locale={locale} testId="invitation-first-layer" existingAccount />} />
      </section>
    </div>
  );
}
