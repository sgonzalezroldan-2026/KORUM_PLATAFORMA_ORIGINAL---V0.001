import { getTranslations } from 'next-intl/server';
import { z } from 'zod';
import { renderZeroBalanceCertificatePdf } from '@/core/entity/zero-balance-certificate';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { isLocale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
import { noStoreJson, privatePdfResponse } from '@/lib/http/private-response';
import { getPrisma } from '@/lib/prisma';
import { loadZeroBalanceOrganization } from '@/repositories/entity-debt.repository';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, TenantAccessError } from '@/repositories/tenant-guard';
import { zeroBalanceCertificateAvailable } from '@/services/entity/exit-balance';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';

/**
 * Certificado de saldo cero en PDF (Sprint 5.20c3b, decisión 217): «a [fecha], la entidad no debe nada a KORUM ni tiene contracargos abiertos». Descarga de solo
 * lectura (`GET`, como un enlace). La persona sale de la sesión (firmante con segundo factor, o el Super-Admin con registro) y la entidad, de su `orgSlug`. Solo
 * se emite con la baja pedida (o el cierre de KORUM anunciado) y si en ese momento no queda nada pendiente ni en marcha (`zeroBalanceCertificateAvailable`:
 * deuda, contracargos que se le puedan reclamar, un pago a KORUM desde el panel que aún se mueve, un cargo de devoluciones por nacer, algo en marcha o dinero por mover); si
 * no, `409`. Nada se guarda en el servidor ni en caché; la descarga queda en la auditoría con la fecha que certifica.
 */

const query = z.object({ org: z.string().min(1).max(80), lang: z.string().refine(isLocale) });

export async function GET(request: Request) {
  const actor = await getSessionActor();
  // Solo desde el propio panel (o escribiendo la dirección): un enlace puesto en otra web no puede forzar la descarga ni dejar su fila en la auditoría.
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site'))) return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_zero_balance_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/saldo-cero', metadata: { reason: 'SECOND_FACTOR' } });
    return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
  }
  const url = new URL(request.url);
  const parsed = query.safeParse({ org: url.searchParams.get('org'), lang: url.searchParams.get('lang') });
  if (!parsed.success || !isLocale(parsed.data.lang)) return noStoreJson({ ok: false, error: 'INVALID_INPUT' }, 400);
  const { org, lang } = parsed.data;

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, org);
  if (!organizationId) return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
  try {
    const organization = await loadZeroBalanceOrganization(db, actor, organizationId);
    if (!organization) return noStoreJson({ ok: false, error: 'NOT_FOUND' }, 404);
    const asOf = new Date();
    if (!(await zeroBalanceCertificateAvailable(db, organizationId, asOf))) return noStoreJson({ ok: false, error: 'NOT_CLEAR' }, 409);
    const [t, invoicing] = await Promise.all([getTranslations({ locale: lang, namespace: 'panel.settings.exit.certificatePdf' }), loadInvoicingContext(db)]);
    const bytes = renderZeroBalanceCertificatePdf(
      {
        issuerName: invoicing?.issuerName ?? 'KORUM',
        issuerTaxId: invoicing?.issuerTaxId ?? null,
        entityName: organization.name,
        legalName: organization.legalName,
        entityTaxId: organization.cif,
        asOf,
        locale: lang
      },
      (key, values) => t(key as never, values as never)
    );
    await recordAudit(db, actor, { action: 'organization.zero_balance_certificate_downloaded', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { asOf: asOf.toISOString() } }, { required: true });
    return privatePdfResponse(bytes, t('fileName', { date: madridIsoDate(asOf) }));
  } catch (error) {
    if (error instanceof TenantAccessError) return noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
    throw error;
  }
}
