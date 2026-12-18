import { getFormatter, getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { renderCourseReportPdf } from '@/core/pdf/course-report-pdf';
import { isLocale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
import { noStoreJson, privatePdfResponse } from '@/lib/http/private-response';
import { getPrisma } from '@/lib/prisma';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { achievementsPath } from '@/lib/seo/portal-routes';
import { loadCourseReportData } from '@/repositories/course-report.repository';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, TenantAccessError } from '@/repositories/tenant-guard';
import { courseReportContent } from '@/services/panel/course-report.service';
import { getStorageProvider } from '@/services/storage/provider-factory';

/**
 * La memoria del curso en PDF, una hoja (Sprint 5.25c, R-24). Descarga de solo lectura (`GET`, como un enlace): la persona sale de la sesión (firmante con segundo
 * factor, o el Super-Admin con registro) y la entidad, de su `orgSlug`. Nada se guarda en el servidor ni en caché; la descarga queda en la auditoría con el curso y
 * si llevaba los nombres de quienes firman.
 */

const query = z.object({
  org: z.string().min(1).max(80),
  lang: z.string().refine(isLocale),
  curso: z
    .string()
    .regex(/^\d{4}-\d{4}$/)
    .nullable(),
  nombres: z.enum(['0', '1'])
});

export async function GET(request: Request) {
  const actor = await getSessionActor();
  // Solo desde el propio panel (o escribiendo la dirección): un enlace puesto en otra web no puede forzar la descarga ni dejar su fila en la auditoría.
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site'))) return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_course_report_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/memoria', metadata: { reason: 'SECOND_FACTOR' } });
    return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
  }
  const url = new URL(request.url);
  const parsed = query.safeParse({ org: url.searchParams.get('org'), lang: url.searchParams.get('lang'), curso: url.searchParams.get('curso'), nombres: url.searchParams.get('nombres') ?? '1' });
  if (!parsed.success || !isLocale(parsed.data.lang)) return noStoreJson({ ok: false, error: 'INVALID_INPUT' }, 400);
  const { org, lang, curso, nombres } = parsed.data;

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, org);
  if (!organizationId) return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
  try {
    const now = new Date();
    const data = await loadCourseReportData(db, actor, organizationId, curso, now);
    const [t, tStamps, format] = await Promise.all([getTranslations({ locale: lang, namespace: 'panel.courseReport.pdf' }), getTranslations({ locale: lang, namespace: 'milestones.stamp' }), getFormatter({ locale: lang })]);
    const content = await courseReportContent(data, (key, values) => t(key as never, values as never), {
      locale: lang,
      includeNames: nombres === '1',
      achievementsUrl: absoluteUrl(lang, achievementsPath(data.entity.slug)),
      generatedOn: format.dateTime(now, { dateStyle: 'long', timeZone: 'Europe/Madrid' }),
      storage: getStorageProvider(),
      stampLabel: (key) => tStamps(key as never),
      shortDate: (date) => format.dateTime(date, { day: 'numeric', month: 'short', timeZone: 'Europe/Madrid' })
    });
    const bytes = renderCourseReportPdf(content);
    await recordAudit(db, actor, { action: 'organization.course_report_downloaded', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { course: data.course, signerNames: nombres === '1' } }, { required: true });
    return privatePdfResponse(bytes, t('fileName', { course: data.course }));
  } catch (error) {
    if (error instanceof TenantAccessError) return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
    throw error;
  }
}
