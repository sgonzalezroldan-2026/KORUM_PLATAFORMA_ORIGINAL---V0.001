import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getKeyring } from '@/config/keyring';
import { CONTACT_PHONE_MAX_LENGTH, normalizeContactPhone } from '@/core/tax/contact-phone';
import { Model182FilingError } from '@/core/tax/model182-filing';
import { Model182FormatError } from '@/core/tax/model182-format';
import { CONTACT_NAME_MAX_LENGTH, CONTACT_NAME_MIN_LENGTH, isDeclarationNumber } from '@/core/tax/model182-number';
import { exportModel182, Model182BusyError, Model182NotAllowedError } from '@/core/tax/model182.service';
import { getSessionActor } from '@/lib/auth/session';
import { isSameOrigin } from '@/lib/http/same-origin';
import { getPrisma } from '@/lib/prisma';
import { findClosedOrganizationIdBySlug, findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';

/**
 * Descarga del fichero del Modelo 182 (Sprint 4.1, QA-REG02). Es una ruta porque entrega un fichero. Quien llama sale de la sesión (firmante con
 * segundo factor), la entidad de su `orgSlug` y la petición tiene que venir de la propia web. El servicio `exportModel182` comprueba además
 * que la Ley 49/2002 esté **verificada**: sin ella responde 409 y deja el intento en la auditoría. El teléfono (9 cifras) y la persona de contacto
 * («apellidos y nombre», como mucho 40 caracteres; en el panel, por defecto el nombre de la cuenta) los escribe quien descarga. Desde el Sprint 5.22a
 * admite la declaración complementaria y la sustitutiva, con el número de la anterior. Las cifras de lo que quedó fuera y el número de justificante
 * viajan en cabeceras, para que la pantalla los diga; el fichero no se guarda en ningún sitio (sí, por donante, el HMAC del NIF y el importe:
 * `model182-filing.ts`).
 */

const FIRST_YEAR = 2024;

const input = z.object({
  orgSlug: z.string().min(1).max(80),
  fiscalYear: z.number().int().min(FIRST_YEAR).max(2100),
  contactPhone: z.string().max(CONTACT_PHONE_MAX_LENGTH),
  /** «Apellidos y nombre» de la persona de contacto. Obligatorio al entregar la copia de una entidad cerrada (Sprint 5.10d); en el panel, sin él vale el de la cuenta. */
  contactName: z.string().trim().max(CONTACT_NAME_MAX_LENGTH).optional(),
  kind: z.enum(['NORMAL', 'COMPLEMENTARY', 'SUBSTITUTE']).default('NORMAL'),
  previousDeclarationNumber: z.string().trim().max(20).optional(),
  declarationNumber: z.string().trim().max(20).optional()
});

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  const actor = await getSessionActor();
  const db = getPrisma();
  const deny = async (reason: string) => {
    if (actor.kind === 'user') await recordAudit(db, actor, { action: 'api.panel_modelo182_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/modelo-182', metadata: { reason } });
    return json({ ok: false, error: 'FORBIDDEN' }, 403);
  };
  if (!isSameOrigin(request)) return deny('ORIGIN');
  if (actor.kind !== 'user' || actor.secondFactor !== true) return deny('SECOND_FACTOR');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  }
  const parsed = input.safeParse(body);
  if (!parsed.success) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const contactPhone = normalizeContactPhone(parsed.data.contactPhone);
  if (!/^\d{9}$/.test(contactPhone)) return json({ ok: false, error: 'PHONE_INVALID' }, 422);
  const { kind } = parsed.data;
  const previousDeclarationNumber = parsed.data.previousDeclarationNumber || undefined;
  const declarationNumber = parsed.data.declarationNumber || undefined;
  if (kind !== 'NORMAL' && !isDeclarationNumber(previousDeclarationNumber ?? '')) return json({ ok: false, error: 'PREVIOUS_INVALID' }, 422);
  if (declarationNumber !== undefined && (!isDeclarationNumber(declarationNumber) || declarationNumber === previousDeclarationNumber)) return json({ ok: false, error: 'NUMBER_INVALID' }, 422);
  const typedName = parsed.data.contactName || undefined;
  if (typedName !== undefined && typedName.length < CONTACT_NAME_MIN_LENGTH) return json({ ok: false, error: 'CONTACT_NAME_INVALID' }, 422);

  // Una entidad cerrada solo la pide el Super-Admin que ha abierto su copia bloqueada (Sprint 5.10d): el servicio lo vuelve a comprobar.
  const organizationId = (await findOrganizationIdBySlug(db, parsed.data.orgSlug)) ?? (actor.isSuperadmin ? await findClosedOrganizationIdBySlug(db, parsed.data.orgSlug) : null);
  if (!organizationId) return deny('UNKNOWN_ORGANIZATION');
  // En el panel, quien firma es el contacto. Al entregar la copia de una entidad cerrada, el Super-Admin escribe el contacto que corresponde: nunca su propio nombre.
  const closedDelivery = actor.isSuperadmin;
  if (closedDelivery && !typedName) return json({ ok: false, error: 'CONTACT_NAME_REQUIRED' }, 422);
  const contactName = typedName ?? (await db.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? '';

  try {
    const result = await exportModel182(db, getKeyring(), actor, {
      organizationId,
      fiscalYear: parsed.data.fiscalYear,
      contactPhone,
      contactName,
      kind,
      ...(kind === 'NORMAL' ? {} : { previousDeclarationNumber }),
      ...(declarationNumber ? { declarationNumber } : {})
    });
    return new NextResponse(new Uint8Array(result.bytes), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=ISO-8859-1',
        'Content-Disposition': `attachment; filename="modelo182-${parsed.data.fiscalYear}-${result.declarationNumber}.txt"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Korum-Declaration-Number': result.declarationNumber,
        'X-Korum-Donors': String(result.donorCount),
        'X-Korum-Total-Cents': String(result.totalCents),
        'X-Korum-Excluded': String(result.excluded.contributions),
        'X-Korum-Excluded-Cents': String(result.excluded.amountCents),
        'X-Korum-Unresolved': String(result.unresolved.contributions),
        'X-Korum-Unresolved-Cents': String(result.unresolved.amountCents),
        'X-Korum-Returned': String(result.returned.contributions),
        'X-Korum-Returned-Cents': String(result.returned.amountCents),
        'X-Korum-Disputed': String(result.disputed.contributions),
        'X-Korum-Disputed-Cents': String(result.disputed.amountCents)
      }
    });
  } catch (error) {
    if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
    if (error instanceof ResourceNotFoundError) return json({ ok: false, error: 'NOT_FOUND' }, 404);
    if (error instanceof Model182NotAllowedError) return json({ ok: false, error: error.reason }, 409);
    if (error instanceof Model182FilingError) return json({ ok: false, error: error.reason }, 409);
    if (error instanceof Model182FormatError) return json({ ok: false, error: 'FORMAT' }, 422);
    // La fila de la entidad está ocupada (una liquidación larga): nada se ha guardado y se puede volver a probar en unos segundos (N131 (5)).
    if (error instanceof Model182BusyError) return NextResponse.json({ ok: false, error: 'BUSY' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'private, no-store' } });
    throw error;
  }
}
