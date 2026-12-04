import { z } from 'zod';
import { isLocale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
import { invoiceJson, invoicePdfResponse, invoiceTexts } from '@/lib/invoicing/invoice-response';
import { getPrisma } from '@/lib/prisma';
import { downloadPayoutInvoice } from '@/repositories/invoice-document.repository';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { TenantAccessError } from '@/repositories/tenant-guard';

/**
 * Factura de KORUM de una liquidación de la entidad, o del cargo por las devoluciones que provocó (Sprint 5.20b2), en PDF (Sprint 5.20b, decisión 50): la persona sale de la sesión (firmante con segundo factor) y la
 * entidad, de su `orgSlug`. Una factura de otra entidad, de un comercio o de una compra responde igual que una que no existe. Solo lectura (`GET`).
 */

const query = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647), org: z.string().min(1).max(80), lang: z.string().refine(isLocale) });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getSessionActor();
  // Solo desde el propio panel (o escribiendo la dirección): un enlace puesto en otra web no puede forzar la descarga ni dejar su fila en la auditoría.
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site')) || actor.kind !== 'user') return invoiceJson({ ok: false, error: 'FORBIDDEN' }, 403);
  const url = new URL(request.url);
  const parsed = query.safeParse({ id: (await params).id, org: url.searchParams.get('org'), lang: url.searchParams.get('lang') });
  if (!parsed.success || !isLocale(parsed.data.lang)) return invoiceJson({ ok: false, error: 'INVALID_INPUT' }, 400);
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, parsed.data.org);
  if (!organizationId) return invoiceJson({ ok: false, error: 'FORBIDDEN' }, 403);
  try {
    const pdf = await downloadPayoutInvoice(db, actor, organizationId, parsed.data.id, parsed.data.lang, await invoiceTexts(parsed.data.lang));
    return pdf ? invoicePdfResponse(pdf.bytes, pdf.invoiceNumber) : invoiceJson({ ok: false, error: 'NOT_FOUND' }, 404);
  } catch (error) {
    if (error instanceof TenantAccessError) return invoiceJson({ ok: false, error: 'FORBIDDEN' }, 403);
    throw error;
  }
}
