import sharp from 'sharp';
import { formatCents, formatCount, type MoneyLocale } from '@/core/finance/money';
import type { CourseReportAchievementPdf, CourseReportPdfContent, ReportJpeg } from '@/core/pdf/course-report-pdf';
import { localizeRow } from '@/core/public/view-model';
import { thankedSponsorNames } from '@/core/sponsors/sponsor-thanks';
import { reportError } from '@/lib/error-reporting';
import type { MilestoneKey } from '@/core/public/milestones';
import type { CourseReportData, ReportPhoto } from '@/repositories/course-report.repository';
import type { StorageProvider } from '@/services/storage/storage-provider';

/**
 * Prepara lo que la memoria del curso pinta (Sprint 5.25c): los textos en el idioma de la persona y las fotos Antes / Después reducidas. Una foto que no se puede
 * leer deja su hueco vacío y se registra; nunca impide descargar la memoria.
 */

/** 4:3 a algo más de 200 puntos por pulgada en el hueco de la hoja: nítido al imprimir y ligero para enviar. */
export const REPORT_PHOTO = { width: 400, height: 300, quality: 72 } as const;

/** Tope de fotos que se preparan: la hoja no enseña más logros con foto que estos. */
export const REPORT_PHOTO_ACHIEVEMENTS = 8;

const MAX_SOURCE_BYTES = 12 * 1024 * 1024;

async function loadPhoto(storage: StorageProvider, photo: ReportPhoto | null): Promise<ReportJpeg | null> {
  if (!photo) return null;
  try {
    const source = await storage.read(photo.bucket, photo.objectKey, MAX_SOURCE_BYTES);
    if (!source) return null;
    const { data, info } = await sharp(source)
      .rotate()
      .resize(REPORT_PHOTO.width, REPORT_PHOTO.height, { fit: 'cover' })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .jpeg({ quality: REPORT_PHOTO.quality })
      .toBuffer({ resolveWithObject: true });
    return { bytes: data, width: info.width, height: info.height };
  } catch (error) {
    reportError(error, { stage: 'course-report-photo' });
    return null;
  }
}

/** Los logros con su título en el idioma pedido (si la entidad lo tradujo) y sus fotos. */
export async function prepareAchievements(data: CourseReportData, locale: MoneyLocale, storage: StorageProvider, facts: (raised: string, contributions: number) => string): Promise<CourseReportAchievementPdf[]> {
  // Primero los que tienen fotos (la hoja los pone delante), y solo se leen las de esos.
  const ordered = [...data.achievements].sort((a, b) => Number(!(a.before || a.after)) - Number(!(b.before || b.after)));
  return Promise.all(
    ordered.map(async (achievement, index) => {
      const { row } = localizeRow({ title: achievement.title, description: '', translationsJson: achievement.translationsJson }, locale, data.entity.contentLocale);
      const withPhotos = index < REPORT_PHOTO_ACHIEVEMENTS;
      return {
        title: row.title,
        facts: facts(formatCents(achievement.raisedCents, locale), achievement.contributions),
        before: withPhotos ? await loadPhoto(storage, achievement.before) : null,
        after: withPhotos ? await loadPhoto(storage, achievement.after) : null
      };
    })
  );
}

/** Comercios amigos por su nombre, una vez cada uno: los de publicidad (por categoría) y los que donan si la entidad les da las gracias. */
export function reportSponsorNames(data: CourseReportData): string[] {
  const thanked = thankedSponsorNames(data.sponsors.thanked, data.entity.contentLocale, data.sponsors.hidden);
  const seen = new Set<string>();
  return [...data.sponsors.advertising, ...thanked].filter((name) => {
    const key = name.trim().toLocaleLowerCase('es');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Traductor de `panel.courseReport.pdf` en el idioma de la persona. */
export type ReportTranslator = (key: string, values?: Record<string, string | number>) => string;

export interface CourseReportOptions {
  locale: MoneyLocale;
  /** La casilla del panel: sin ella la hoja dice solo los cargos de quienes firman. */
  includeNames: boolean;
  achievementsUrl: string;
  generatedOn: string;
  storage: StorageProvider;
  /** El nombre de un sello en el idioma de la persona (`milestones.stamp.*`) y su fecha corta («14 oct»). */
  stampLabel: (key: MilestoneKey) => string;
  shortDate: (date: Date) => string;
}

export async function courseReportContent(data: CourseReportData, t: ReportTranslator, options: CourseReportOptions): Promise<CourseReportPdfContent> {
  const achievements = await prepareAchievements(data, options.locale, options.storage, (raised, contributions) => t('facts', { raised, count: contributions }));
  return {
    title: t('title', { course: data.course }),
    entityName: data.entity.name,
    figures: [
      { value: formatCount(data.totals.achievements, options.locale), label: t('figures.achievements', { count: data.totals.achievements }) },
      { value: formatCount(data.totals.contributions, options.locale), label: t('figures.contributions', { count: data.totals.contributions }) },
      { value: formatCents(data.totals.raisedCents, options.locale), label: t('figures.raised') }
    ],
    achievementsHeading: t('achievementsHeading'),
    achievementsEmpty: t('achievementsEmpty'),
    achievements,
    achievementsNotListed: data.totals.achievements - achievements.length,
    beforeLabel: t('before'),
    afterLabel: t('after'),
    ideasHeading: t('ideasHeading'),
    ideas: data.ideas,
    sponsorsHeading: t('sponsorsHeading'),
    sponsors: reportSponsorNames(data),
    seals: data.milestones
      ? { heading: t('sealsHeading'), empty: t('sealsEmpty'), items: data.milestones.stamps.map((stamp) => (stamp.at ? `${options.stampLabel(stamp.key)} (${options.shortDate(stamp.at)})` : options.stampLabel(stamp.key))) }
      : null,
    signersHeading: t('signersHeading'),
    signers: data.signers.map((signer) => {
      const role = signer.roleLabel?.trim() || t(`roles.${signer.role}`);
      return options.includeNames ? `${signer.name} · ${role}` : role;
    }),
    emptyList: t('emptyList'),
    emptyIdeas: t('emptyIdeas'),
    more: (count) => t('more', { count }),
    footer: [t('footerBrand', { url: options.achievementsUrl }), t('footerDate', { date: options.generatedOn })]
  };
}
