import { getFormatter, getTranslations } from 'next-intl/server';
import { EmptyState } from '@/components/ui/empty-state';
import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import { serviceReference } from '@/core/finance/korum-payment-rules';
import { formatCents, type MoneyLocale } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import type { AuditChainAlertDetail } from '@/core/admin/console-alert-details';
import type { ConsoleAlert, ConsoleJobRun } from '@/repositories/console.repository';
import { BlockedMoneyAlert } from './blocked-money-alert';
import { InvoiceManualAlert } from './invoice-manual-alert';
import { RequeueEmailsButton, ResolveAlertButton, StuckResolver } from './alert-actions';
import { SponsorInvoiceDecision } from './sponsor-invoice-decision';
import { StuckNoticeReview } from './stuck-notice-review';
import { isLocalRejection, VerifactuAlertActions, VerifactuAlertText } from './verifactu-alert';

/** Tipos de descuadre que la conciliación puede registrar (`detailJson.kind`): cualquier otro valor no se pinta (no tiene texto). */
const RECONCILIATION_KINDS = new Set(['MISSING_LOCALLY', 'MISSING_AT_PSP', 'AMOUNT_MISMATCH', 'AUTHCODE_MISMATCH', 'CLEARING_NEGATIVE', 'RAISED_MISMATCH', 'OVER_GOAL_MISMATCH', 'CHARGEBACK_MISMATCH', 'REFUNDS_PAYABLE_MISMATCH', 'ENTITY_CHARGE_MISMATCH', 'BREACH_DEBT_MISMATCH', 'REVIEW_RETURN_MISMATCH', 'REFUND_MISSING_LOCALLY', 'REFUND_MISSING_AT_PSP', 'SPLIT_LEDGER_MISMATCH', 'PAYOUT_SPLITS_MISMATCH', 'REFUNDS_UNCHECKED']);
const SEVERITY_STYLE = { CRITICAL: 'bg-red-100 text-red-950', WARNING: 'bg-amber-100 text-amber-950', INFO: 'bg-slate-100 text-slate-900' } as const;
/** Las horas se ven en la hora de España: el servidor puede estar en UTC y una hora de diferencia en una alerta confunde. */
const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;

/**
 * Bandeja de alertas abiertas (Sprint 5.1): gravedad, repeticiones, entidad afectada, el tipo de descuadre en la conciliación con Paycomet y
 * el botón de resolver. Las devoluciones y facturas de resultado desconocido solo se cierran con su resolución a mano (comprobando antes qué pasó).
 */
export async function OpsAlerts({ alerts, openTotal, locale }: { alerts: ConsoleAlert[]; openTotal: number; locale: string }) {
  const t = await getTranslations({ locale, namespace: 'admin' });
  const format = await getFormatter({ locale });

  if (alerts.length === 0) return <EmptyState headingLevel={3} title={t('noAlertsTitle')} description={t('noAlertsText')} />;

  return (
    <>
      {openTotal > alerts.length ? <p className="text-sm text-ink-soft">{t('alertsCapped', { shown: alerts.length, total: openTotal })}</p> : null}
      <ul className="flex flex-col gap-3" data-testid="ops-alerts">
        {alerts.map((alert) => (
          <li key={alert.id} className="flex flex-col gap-3 rounded-xl border-2 border-varsity-navy/15 bg-white p-3" data-alert={alert.type}>
            <div className="flex flex-col gap-1 md:flex-row md:items-start md:justify-between">
              <p id={`alert-title-${alert.id}`} className="font-bold text-varsity-navy">
                <span className={`me-2 rounded-full px-2 py-0.5 text-xs font-extrabold ${SEVERITY_STYLE[alert.severity]}`}>{t(`severity.${alert.severity}`)}</span>
                {/* La de una devolución parcial retenida (Sprint 5.19c) es un descuadre de la conciliación, pero dice qué es. */}
                {alert.heldRefundId !== null
                  ? t('alerts.heldRefund.title')
                  : alert.verifactu && isLocalRejection(alert.verifactu)
                    ? t('alerts.verifactu.localTitle')
                    : t(`alertType.${alert.type}`)}
                {alert.organization ? ` · ${alert.organization.name}` : ''}
                {alert.kind && RECONCILIATION_KINDS.has(alert.kind) ? <span className="mt-1 block text-sm font-normal text-ink-soft">{t(`alerts.kind.${alert.kind}`)}</span> : null}
                {alert.autoDelivery ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="auto-delivery-detail">
                    {[
                      alert.autoDelivery.initiativeId !== null ? t('alerts.autoDelivery.campaign', { id: alert.autoDelivery.initiativeId }) : t('alerts.autoDelivery.fund'),
                      // Un motivo sin texto propio en el catálogo (`admin.alerts.autoDelivery.reason.*`) se pinta como «otro motivo», nunca con su código.
                      t(`alerts.autoDelivery.reason.${alert.autoDelivery.reason && t.has(`alerts.autoDelivery.reason.${alert.autoDelivery.reason}`) ? alert.autoDelivery.reason : 'OTHER'}`),
                      ...(alert.autoDelivery.dueAt ? [t('alerts.autoDelivery.since', { date: format.dateTime(new Date(alert.autoDelivery.dueAt), { dateStyle: 'medium', timeZone: 'Europe/Madrid' }) })] : [])
                    ].join(' · ')}
                    {`. ${t('alerts.autoDelivery.retry')}`}
                  </span>
                ) : null}
                {alert.risk ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="risk-detail">
                    {t(`alerts.risk.${alert.risk.kind}`, { count: alert.risk.count, charges: alert.risk.charges, days: alert.risk.windowDays, pct: format.number(alert.risk.rateBps / 10_000, { style: 'percent', maximumFractionDigits: 2 }) })}
                  </span>
                ) : null}
                {alert.invoice?.kind === 'PENDING' ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="invoice-pending-detail">
                    {t(`alerts.invoicePending.${alert.invoice.target}`)}
                    {alert.invoice.reason ? ` · ${t(`alerts.invoicePending.reason.${alert.invoice.reason}`)}` : ''}
                    {`. ${t(alert.invoice.manual ? 'alerts.invoicePending.manual' : 'alerts.invoicePending.retry')}`}
                  </span>
                ) : null}
                {alert.debtChargeback ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="debt-chargeback-detail">
                    {[
                      alert.debtChargeback.korumPayment
                        ? t(`alerts.korumPaymentChargeback.${alert.debtChargeback.korumPayment.outcome}`, { reference: alert.debtChargeback.korumPayment.serviceId !== null ? serviceReference(alert.debtChargeback.korumPayment.serviceId) : '—' })
                        : null,
                      alert.debtChargeback.korumPayment?.serviceReopened ? t('alerts.korumPaymentChargeback.reopened') : null,
                      alert.debtChargeback.refund?.kind === 'REFUNDED_TWICE'
                        ? t('alerts.debtChargeback.refundedTwice', { amount: formatCents(alert.debtChargeback.refund.amountCents, locale as MoneyLocale) })
                        : alert.debtChargeback.refund?.kind === 'REFUNDED_BEFORE'
                          ? t('alerts.debtChargeback.refundedBefore', { amount: formatCents(alert.debtChargeback.refund.amountCents, locale as MoneyLocale) })
                          : alert.debtChargeback.refund?.kind === 'REFUND_IN_FLIGHT'
                            ? t('alerts.debtChargeback.refundInFlight')
                            : null,
                      alert.debtChargeback.liftedSuspensions > 0 ? t('alerts.debtChargeback.suspensionLifted', { count: alert.debtChargeback.liftedSuspensions }) : null,
                      alert.debtChargeback.fullDeductionOff ? t('alerts.debtChargeback.fullDeductionOff') : null,
                      alert.debtChargeback.entityClosed ? t(alert.debtChargeback.korumPayment ? 'alerts.korumPaymentChargeback.entityClosed' : 'alerts.debtChargeback.entityClosed') : null
                    ]
                      .filter((text): text is string => text !== null)
                      .join(' ')}
                  </span>
                ) : null}
                {alert.suspendedForDebtOnly ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="suspended-debt-only-detail">
                    {t('alerts.suspendedFunds.debtOnly')}
                  </span>
                ) : null}
                {alert.imageRequest ? (
                  <span className="mt-1 block text-sm font-normal whitespace-pre-line wrap-break-word text-ink-soft" data-testid="image-unchanged-detail">
                    {[[alert.imageRequest.code, alert.imageRequest.subject].filter(Boolean).join(' · '), alert.imageRequest.message || t('alerts.imageRemovalUnchanged.textDeleted')].join('\n')}
                  </span>
                ) : null}
                {alert.stuckNotice ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="stuck-notice-detail">
                    {t(`alerts.stuckNotice.${alert.stuckNotice.notice}`, { order: alert.stuckNotice.order ?? '—' })}
                    {alert.stuckNotice.amountCents !== null ? ` · ${formatCents(alert.stuckNotice.amountCents, locale as MoneyLocale)}` : ''}
                    {alert.stuckNotice.receivedAt ? ` · ${t(alert.type === 'REFUND_NOTICE_REPEATED' ? 'alerts.repeatedRefund.bankDate' : 'alerts.stuckNotice.since', { date: format.dateTime(new Date(alert.stuckNotice.receivedAt), TIME) })}` : ''}
                  </span>
                ) : null}
                {alert.verifactu ? <VerifactuAlertText detail={alert.verifactu} locale={locale} /> : null}
                {alert.auditChain ? (
                  <span className="mt-1 block text-sm font-normal text-ink-soft" data-testid="audit-chain-detail">
                    {auditChainText(alert.auditChain, (key, values) => t(`alerts.auditChain.${key}`, values), (iso) => format.dateTime(new Date(iso), TIME))}
                  </span>
                ) : null}
              </p>
              <p className="text-sm text-ink-soft">{t('alertMeta', { count: alert.occurrences, date: format.dateTime(alert.lastSeenAt, TIME) })}</p>
            </div>
            {alert.type === 'PAYOUT_BLOCKED' || alert.type === 'ACTIVITY_FUND_WINDOW' ? (
              <BlockedMoneyAlert alertId={alert.id} type={alert.type} figures={alert.figures} describedBy={`alert-title-${alert.id}`} />
            ) : alert.type === 'CHARGEBACK_IN_REVIEW' && alert.resolvableId !== null ? (
              // Un contracargo en revisión se cierra solo desde su caso, con su asiento y el aviso a la entidad.
              <Link href={`/admin/contracargos?caso=${alert.resolvableId}#caso-${alert.resolvableId}`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-chargeback-link">
                {t('alerts.chargeback.open', { reference: chargebackReference(alert.resolvableId) })}
              </Link>
            ) : alert.type === 'CHARGEBACK_REVIEW_RETURN_PENDING' && alert.resolvableId !== null ? (
              // La transferencia tras revisar un contracargo a favor de la entidad se marca hecha en «Contracargos», con su referencia y su asiento.
              <Link href={`/admin/contracargos#transferencia-${alert.resolvableId}`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-review-return-link">
                {t('alerts.reviewReturn.open')}
              </Link>
            ) : alert.type === 'EXIT_WAITING' ? (
              // Se cierra sola cuando la baja deja de esperar (Sprint 5.20c3c, N89): el motivo está en «Suspensión y cierre» de la ficha 360º.
              <div className="flex flex-col gap-2">
                <p className="text-sm text-ink-soft">{t('alerts.exitWaiting.explain')}</p>
                {alert.organization ? (
                  <Link href={`/admin/entidades/${alert.organization.id}#situacion`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-exit-waiting-link">
                    {t('alerts.exitWaiting.open')}
                  </Link>
                ) : null}
              </div>
            ) : alert.type === 'ENTITY_DEBT_FULL_COLLECTION' ? (
              // Se cierra sola cuando la entidad ya no tiene ninguna deuda que se cobre entera (pagada, rebajada o con el plazo ampliado): se gestiona en «Deudas».
              <Link href="/admin/deudas#abiertas" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-debt-link">
                {t('alerts.debt.open')}
              </Link>
            ) : alert.type === 'IMAGE_REMOVAL_OVERDUE' ? (
              // Se cierra sola al resolver la petición (Sprint 5.24a, `L-008`): desde Soporte KORUM retira la imagen y la da por atendida.
              <Link href="/admin/soporte#removals-title" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-image-removal-link">
                {t('alerts.imageRemoval.open')}
              </Link>
            ) : alert.type === 'IMAGE_REMOVAL_UNCHANGED' ? (
              // La entidad la dio por retirada sin haber cambiado ninguna imagen (N153): se comprueba en su ficha y la cierra el Super-Admin.
              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
                <p className="w-full text-sm text-ink-soft">{t('alerts.imageRemovalUnchanged.explain')}</p>
                {alert.organization ? (
                  <Link href={`/admin/entidades/${alert.organization.id}#imagenes`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-image-unchanged-link">
                    {t('alerts.imageRemovalUnchanged.open')}
                  </Link>
                ) : null}
                <ResolveAlertButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} />
              </div>
            ) : alert.type === 'ENTITY_DEBT_PAYMENT_CHARGEBACK' ? (
              // El banco devolvió un pago de deuda: la deuda ya ha vuelto sola. Si con ese pago se levantó una suspensión, decide el Super-Admin si vuelve; después la cierra.
              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
                <Link href="/admin/deudas#abiertas" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-debt-payment-link">
                  {t('alerts.debt.open')}
                </Link>
                <ResolveAlertButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} />
              </div>
            ) : alert.type === 'KORUM_PAYMENT_CHARGEBACK' ? (
              // El banco devolvió una aportación o el pago de un servicio (Sprint 5.20c4): el libro ya está al día; los servicios de la entidad, en su ficha 360º.
              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
                {alert.organization ? (
                  <Link href={`/admin/entidades/${alert.organization.id}#servicios-korum`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-korum-payment-link">
                    {t('alerts.korumPaymentChargeback.open')}
                  </Link>
                ) : null}
                <ResolveAlertButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} />
              </div>
            ) : alert.heldRefundId !== null ? (
              // Una devolución parcial retenida se libera o se anula en «Contracargos»; si ya no está retenida (se devolvió), se cierra con el botón.
              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
                <Link href={`/admin/contracargos#devolucion-${alert.heldRefundId}`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline" data-testid="alert-held-refund-link">
                  {t('alerts.heldRefund.open')}
                </Link>
                <ResolveAlertButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} />
              </div>
            ) : alert.type === 'REFUND_NOTICE_REPEATED' ? (
              // Un segundo aviso de devolución no se asienta: se comprueba en PAYCOMET y se cierra con una nota (Sprint 5.20c3c, N67).
              <div className="flex flex-col gap-2">
                <p className="text-sm text-ink-soft">{t('alerts.repeatedRefund.explain')}</p>
                <InvoiceManualAlert alertId={alert.id} describedBy={`alert-title-${alert.id}`} kind="repeatedRefund" />
              </div>
            ) : alert.invoice?.kind === 'CHARGEBACK_DECISION' ? (
              <SponsorInvoiceDecision alertId={alert.id} describedBy={`alert-title-${alert.id}`} />
            ) : alert.invoice?.kind === 'PENDING' ? (
              alert.invoice.manual ? <InvoiceManualAlert alertId={alert.id} describedBy={`alert-title-${alert.id}`} /> : null
            ) : (alert.type === 'REFUND_STUCK' || alert.type === 'INVOICE_STUCK') && alert.resolvableId !== null ? (
              <StuckResolver alertType={alert.type} id={alert.resolvableId} debtPayment={alert.debtPayment} refund={alert.stuckRefund} />
            ) : alert.verifactu ? (
              <VerifactuAlertActions alertId={alert.id} detail={alert.verifactu} locale={locale} />
            ) : alert.auditChain ? (
              // La cadena de la auditoría (Sprint 5.11a): la de manipulación la cierra una persona tras investigarla; la de anotaciones sin sellar se cierra sola.
              <div className="flex flex-col gap-2">
                <p className="text-sm text-ink-soft">{t(`alerts.auditChain.explain.${alert.auditChain.kind}`)}</p>
                {alert.auditChain.kind === 'TAMPERED' ? <ResolveAlertButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} /> : null}
              </div>
            ) : alert.type === 'PAYMENT_NOTICE_STUCK' && alert.resolvableId !== null ? (
              // Un aviso de PAYCOMET que no se puede asentar se da por revisado, tras comprobarlo en PAYCOMET, con su nota (Sprint 5.20c3c, N48).
              <StuckNoticeReview eventId={alert.resolvableId} describedBy={`alert-title-${alert.id}`} />
            ) : (
              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-start">
                {alert.requeueTemplate !== null ? <RequeueEmailsButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} /> : null}
                <ResolveAlertButton alertId={alert.id} describedBy={`alert-title-${alert.id}`} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** La línea de la alerta de la cadena de la auditoría (Sprint 5.11a): cuántas anotaciones, de qué tipo y desde qué número; o cuántas siguen sin sellar y desde cuándo. */
function auditChainText(detail: AuditChainAlertDetail, t: (key: string, values?: Record<string, number | string>) => string, date: (iso: string) => string): string {
  if (detail.kind === 'UNCHECKED') return t('unchecked');
  if (detail.kind === 'BACKLOG') return [t('backlog', { rows: detail.rows }), ...(detail.oldestAt ? [t('oldest', { date: date(detail.oldestAt) })] : [])].join(' · ');
  const parts = (['changed', 'person', 'network', 'missing'] as const).filter((part) => detail[part] > 0).map((part) => t(`parts.${part}`, { count: detail[part] }));
  return [t('tampered', { rows: detail.rows }), ...parts, ...(detail.firstSeq !== null ? [t('firstSeq', { seq: detail.firstSeq })] : [])].join(' · ');
}

/** Última ejecución de cada tarea programada (tabla `Job`): estado, cuándo y cuántos intentos. El texto del error vive en la alerta, no aquí. */
export async function JobRuns({ jobs, locale }: { jobs: ConsoleJobRun[]; locale: string }) {
  const t = await getTranslations({ locale, namespace: 'admin.jobs' });
  const format = await getFormatter({ locale });

  if (jobs.length === 0) return <p className="text-ink-soft">{t('none')}</p>;

  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={t('region')} data-testid="job-runs">
      <table className="w-full min-w-lg border-collapse text-start">
        <caption className="sr-only">{t('caption')}</caption>
        <thead>
          <tr className="border-b-2 border-varsity-navy/20 text-sm">
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('task')}
            </th>
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('status')}
            </th>
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('lastRun')}
            </th>
            <th scope="col" className="px-2 py-2 text-end font-corp font-bold">
              {t('attempts')}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-patio-rule">
          {jobs.map((job) => (
            <tr key={job.type} data-job={job.type}>
              <th scope="row" className="px-2 py-2 text-start font-semibold">
                {t(`type.${job.type}`)}
              </th>
              <td className={`px-2 py-2 font-bold ${job.status === 'FAILED' ? 'text-red-800' : ''}`}>{t(`state.${job.status}`)}</td>
              <td className="px-2 py-2">{format.dateTime(job.updatedAt, TIME)}</td>
              <td className="px-2 py-2 text-end tabular-nums">{job.attempts}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
