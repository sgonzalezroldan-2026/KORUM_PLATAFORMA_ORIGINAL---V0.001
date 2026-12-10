import { getTranslations } from 'next-intl/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { renderZeroBalanceCertificatePdf } from '@/core/entity/zero-balance-certificate';
import { isLocale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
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

/** El día del certificado en la hora de España, como lo dice el propio PDF (AAAA-MM-DD). */
const madridDay = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request) {
  const actor = await getSessionActor();
  // Solo desde el propio panel (o escribiendo la dirección): un enlace puesto en otra web no puede forzar la descarga ni dejar su fila en la auditoría.
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site'))) return json({ ok: false, error: 'FORBIDDEN' }, 403);
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_zero_balance_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/saldo-cero', metadata: { reason: 'SECOND_FACTOR' } });
    return json({ ok: false, error: 'FORBIDDEN' }, 403);
  }
  const url = new URL(request.url);
  const parsed = query.safeParse({ org: url.searchParams.get('org'), lang: url.searchParams.get('lang') });
  if (!parsed.success || !isLocale(parsed.data.lang)) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const { org, lang } = parsed.data;

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, org);
  if (!organizationId) return json({ ok: false, error: 'FORBIDDEN' }, 403);
  try {
    const organization = await loadZeroBalanceOrganization(db, actor, organizationId);
    if (!organization) return json({ ok: false, error: 'NOT_FOUND' }, 404);
    const asOf = new Date();
    if (!(await zeroBalanceCertificateAvailable(db, organizationId, asOf))) return json({ ok: false, error: 'NOT_CLEAR' }, 409);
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
    return new NextResponse(Buffer.from(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${t('fileName', { date: madridDay(asOf) })}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      }
    });
  } catch (error) {
    if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
    throw error;
  }
}
