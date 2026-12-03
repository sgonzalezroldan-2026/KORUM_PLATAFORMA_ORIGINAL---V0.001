import { z } from 'zod';
import { getEnv } from '@/config/env';
import { readPurchaseInvoiceLink } from '@/core/tax/purchase-invoice-link';
import { isLocale } from '@/i18n/routing';
import { invoiceJson, invoicePdfResponse, invoiceTexts } from '@/lib/invoicing/invoice-response';
import { getPrisma } from '@/lib/prisma';
import { renderPurchaseInvoicePdf } from '@/services/invoicing/invoice-document.service';

/**
 * Factura simplificada de una compra en PDF (Sprint 5.20b, decisión 21): el enlace del email del recibo, sin cuenta ni contraseña. El enlace lleva solo el
 * número de la compra con su firma (`purchase-invoice:v1`) y abre la factura de la gestión de KORUM de esa compra con sus rectificativas; una simplificada no
 * lleva datos de quien paga. Un enlace con la firma mal y una compra sin factura (aún en preparación, o sin gestión) responden igual. Solo lectura (`GET`).
 */

const query = z.object({ t: z.string().min(3).max(80), lang: z.string().refine(isLocale) });

export async function GET(request: Request) {
  const url = new URL(request.url);
  const parsed = query.safeParse({ t: url.searchParams.get('t'), lang: url.searchParams.get('lang') ?? 'es' });
  if (!parsed.success || !isLocale(parsed.data.lang)) return invoiceJson({ ok: false, error: 'INVALID_INPUT' }, 400);
  const contributionId = readPurchaseInvoiceLink(getEnv().DATA_HMAC_SECRET, parsed.data.t);
  if (contributionId === null) return invoiceJson({ ok: false, error: 'NOT_FOUND' }, 404);
  const pdf = await renderPurchaseInvoicePdf(getPrisma(), contributionId, parsed.data.lang, await invoiceTexts(parsed.data.lang));
  return pdf ? invoicePdfResponse(pdf.bytes, pdf.invoiceNumber) : invoiceJson({ ok: false, error: 'NOT_FOUND' }, 404);
}
