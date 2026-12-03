import { z } from 'zod';
import { isLocale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
import { invoiceJson, invoicePdfResponse, invoiceTexts } from '@/lib/invoicing/invoice-response';
import { getPrisma } from '@/lib/prisma';
import { downloadConsoleInvoice } from '@/repositories/invoice-document.repository';
import { TenantAccessError } from '@/repositories/tenant-guard';

/**
 * Cualquier factura de KORUM en PDF, para la consola (Sprint 5.20b): solo el Super-Admin con el segundo factor de su sesión; a cualquier otra cuenta se le
 * deniega (y, si la petición es válida, queda anotado). Cada descarga queda en la auditoría antes de entregarse. Solo lectura (`GET`).
 */

const query = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647), lang: z.string().refine(isLocale) });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getSessionActor();
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site')) || actor.kind !== 'user') return invoiceJson({ ok: false, error: 'FORBIDDEN' }, 403);
  const parsed = query.safeParse({ id: (await params).id, lang: new URL(request.url).searchParams.get('lang') });
  try {
    // La guardia va antes de mirar la forma de lo pedido: quien no es de KORUM recibe siempre la misma respuesta.
    if (!parsed.success || !isLocale(parsed.data.lang)) {
      if (!actor.isSuperadmin || actor.secondFactor !== true) return invoiceJson({ ok: false, error: 'FORBIDDEN' }, 403);
      return invoiceJson({ ok: false, error: 'INVALID_INPUT' }, 400);
    }
    const pdf = await downloadConsoleInvoice(getPrisma(), actor, parsed.data.id, parsed.data.lang, await invoiceTexts(parsed.data.lang));
    return pdf ? invoicePdfResponse(pdf.bytes, pdf.invoiceNumber) : invoiceJson({ ok: false, error: 'NOT_FOUND' }, 404);
  } catch (error) {
    if (error instanceof TenantAccessError) return invoiceJson({ ok: false, error: 'FORBIDDEN' }, 403);
    throw error;
  }
}
