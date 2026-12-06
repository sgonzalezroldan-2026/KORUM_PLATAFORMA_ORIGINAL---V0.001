import { getTranslations } from 'next-intl/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { renderBreachReceiptPdf } from '@/core/finance/breach-penalty-receipt';
import { debtReference } from '@/core/finance/entity-debt-rules';
import { isLocale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
import { getPrisma } from '@/lib/prisma';
import { entityDebtOwner, loadBreachReceiptRow } from '@/repositories/entity-debt.repository';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, recordCrossTenantAttempt, recordMissingResourceProbe, TenantAccessError } from '@/repositories/tenant-guard';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';

/**
 * Justificante en PDF de una penalización por incumplimiento (Sprint 5.20c3, decisión 196): una indemnización sin IVA ni factura. Descarga de solo lectura
 * (`GET`, como un enlace). La persona sale de la sesión (firmante con segundo factor, o el Super-Admin con registro) y la entidad, de su `orgSlug`: una deuda de
 * otra entidad, o que no es una penalización, responde igual que una que no existe. Nada se guarda en el servidor ni en caché.
 */

const query = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647), org: z.string().min(1).max(80), lang: z.string().refine(isLocale) });

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getSessionActor();
  // Solo desde el propio panel (o escribiendo la dirección): un enlace puesto en otra web no puede forzar la descarga ni dejar su fila en la auditoría.
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site'))) return json({ ok: false, error: 'FORBIDDEN' }, 403);
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_debt_receipt_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/deudas', metadata: { reason: 'SECOND_FACTOR' } });
    return json({ ok: false, error: 'FORBIDDEN' }, 403);
  }
  const url = new URL(request.url);
  const parsed = query.safeParse({ id: (await params).id, org: url.searchParams.get('org'), lang: url.searchParams.get('lang') });
  if (!parsed.success || !isLocale(parsed.data.lang)) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const { id, org, lang } = parsed.data;

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, org);
  if (!organizationId) return json({ ok: false, error: 'FORBIDDEN' }, 403);
  try {
    const row = await loadBreachReceiptRow(db, actor, organizationId, id);
    if (!row || !row.breachReason || !row.breachExplanation) {
      // La misma respuesta exista o no, sea o no de otra entidad; la auditoría sí lo distingue.
      const owner = await entityDebtOwner(db, id);
      const probe = { organizationId, resourceType: 'EntityDebt', resourceId: id };
      if (owner && owner !== organizationId) await recordCrossTenantAttempt(db, actor, { ...probe, ownerOrganizationId: owner });
      else await recordMissingResourceProbe(db, actor, probe);
      return json({ ok: false, error: 'NOT_FOUND' }, 404);
    }
    const [t, reasons, invoicing] = await Promise.all([
      getTranslations({ locale: lang, namespace: 'panel.payouts.debts.receipt' }),
      getTranslations({ locale: lang, namespace: 'panel.payouts.debts.breachReasons' }),
      loadInvoicingContext(db)
    ]);
    const reference = debtReference(row.id);
    const bytes = renderBreachReceiptPdf(
      {
        reference,
        issuerName: invoicing?.issuerName ?? 'KORUM',
        issuerTaxId: invoicing?.issuerTaxId ?? null,
        entityName: row.organization.name,
        legalName: row.organization.legalName,
        initiativeTitle: row.initiative.title,
        walletEscrowId: row.initiative.walletEscrowId,
        reason: reasons(row.breachReason),
        explanation: row.breachExplanation,
        amountCents: row.originalCents,
        outstandingCents: row.outstandingCents,
        noticeAt: row.noticeAt,
        dueAt: row.dueAt,
        generatedAt: new Date(),
        locale: lang
      },
      (key, values) => t(key as never, values as never)
    );
    await recordAudit(db, actor, { action: 'entity_debt.receipt_downloaded', organizationId, targetType: 'EntityDebt', targetId: String(id), metadata: { reference } }, { required: true });
    return new NextResponse(Buffer.from(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="justificante-penalizacion-${reference}.pdf"`,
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
