import { hasLocale } from 'next-intl';
import { setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { routing } from '@/i18n/routing';
import { INITIATIVE_ID_PATTERN } from '@/lib/seo/portal-routes';
import { loadAchievement } from '@/services/portal/achievements-data';

/** Que el logro exista y sea público se decide aquí, antes de enviar nada: un logro que no existe o de otra entidad es un `404` de verdad. */
export default async function AchievementLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string; orgSlug: string; id: string }> }) {
  const { locale, orgSlug, id } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  if (!INITIATIVE_ID_PATTERN.test(id)) notFound();
  await loadAchievement(orgSlug, Number(id), locale);
  return children;
}
