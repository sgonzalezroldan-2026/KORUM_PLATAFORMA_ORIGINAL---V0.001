import { getTranslations } from 'next-intl/server';
import { NextResponse } from 'next/server';
import type { InvoiceDocumentTranslator } from '@/core/tax/invoice-document';
import type { Locale } from '@/i18n/routing';

/**
 * Lo común a las descargas de facturas en PDF (Sprint 5.20b): los rótulos del idioma pedido y la respuesta con el fichero. Nada se guarda en el servidor
 * ni en caché, y la descarga no se indexa.
 */

export const invoiceJson = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });

export async function invoiceTexts(locale: Locale): Promise<InvoiceDocumentTranslator> {
  const t = await getTranslations({ locale, namespace: 'invoiceDocument' });
  return (key, values) => t(key as never, values as never);
}

export function invoicePdfResponse(bytes: Uint8Array, invoiceNumber: string): NextResponse {
  return new NextResponse(Buffer.from(bytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      // El número de factura solo lleva letras, cifras y guiones: va tal cual en el nombre del fichero.
      'Content-Disposition': `attachment; filename="KORUM-${invoiceNumber.replace(/[^A-Za-z0-9-]/g, '')}.pdf"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      'Referrer-Policy': 'no-referrer'
    }
  });
}
