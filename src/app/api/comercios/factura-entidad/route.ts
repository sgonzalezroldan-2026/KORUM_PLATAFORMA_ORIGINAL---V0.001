import { NextResponse } from 'next/server';
import { getEnv } from '@/config/env';
import { verifyCheckoutResult } from '@/core/checkout/checkout-rules';
import { getPrisma } from '@/lib/prisma';
import { entityInvoiceUrlForOrder } from '@/services/sponsors/sponsor-entity-invoice.service';
import { getStorageProvider } from '@/services/storage/provider-factory';

/**
 * Descarga de la factura que la entidad emitió al comercio (Sprint 5.16c, decisión 120), con el enlace firmado de su pedido (`?pedido=&sig=`), el mismo de sus demás
 * documentos. Sin sesión: un pedido sin factura, otro pedido o una firma mala responden igual. Lleva a una URL del almacén de 5 minutos, sin `Referer` ni caché.
 */

const notFound = () => NextResponse.json({ ok: false, error: 'NOT_FOUND' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request) {
  const url = new URL(request.url);
  const order = url.searchParams.get('pedido') ?? '';
  const signature = url.searchParams.get('sig') ?? '';
  if (!/^K[SR][0-9A-F]{16}$/.test(order) || !verifyCheckoutResult(getEnv().DATA_HMAC_SECRET, order, signature)) return notFound();
  const signed = await entityInvoiceUrlForOrder(getPrisma(), getStorageProvider(), order);
  if (!signed) return notFound();
  return NextResponse.redirect(signed, { status: 303, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
