import { getFormatter, getTranslations } from "next-intl/server";
import { formatCents } from "@/core/finance/money";
import type { Locale } from "@/i18n/routing";
import type { AdminKorumPaymentRow } from "@/services/admin/korum-services.service";

/**
 * Los pagos a KORUM de una entidad en la ficha 360º (Sprint 5.20c4): sus aportaciones voluntarias y los servicios que pagó, con su pedido, su importe, su
 * factura (los servicios) y si el banco los devolvió o se le devolvió lo cobrado de más. Solo lectura: el dinero lo mueven los avisos de PAYCOMET.
 */
export async function KorumPaymentsAdmin({
  payments,
  locale,
}: {
  payments: AdminKorumPaymentRow[];
  locale: Locale;
}) {
  const t = await getTranslations({
    locale,
    namespace: "admin.org360.korumServices.payments",
  });
  const format = await getFormatter({ locale });
  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby="korum-payments-admin-title"
      data-testid="korum-payments-admin"
    >
      <h3
        id="korum-payments-admin-title"
        className="font-corp text-base font-extrabold text-varsity-navy"
      >
        {t("title")}
      </h3>
      {payments.length === 0 ? (
        <p className="text-ink-soft" data-testid="korum-payments-admin-empty">
          {t("empty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {payments.map((payment) => (
            <li
              key={payment.id}
              className="flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm"
              data-testid={`admin-korum-payment-${payment.id}`}
            >
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">
                  {payment.serviceReference
                    ? t("service", { reference: payment.serviceReference })
                    : t("support")}
                </span>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${payment.status === "CHARGEBACK" ? "bg-red-100 text-red-950" : "bg-emerald-100 text-emerald-950"}`}
                >
                  {t(`status.${payment.status}`)}
                </span>
              </span>
              <span className="font-corp tabular-nums">
                {t("facts", {
                  order: payment.order,
                  amount: formatCents(payment.amountCents, locale),
                  date: format.dateTime(payment.at, {
                    dateStyle: "medium",
                    timeZone: "Europe/Madrid",
                  }),
                })}
              </span>
              {payment.excessCents > 0 && !payment.excessCancelled ? (
                <span className="text-ink-soft">
                  {t(
                    payment.excessRefunded ? "excessRefunded" : "excessPending",
                    { amount: formatCents(payment.excessCents, locale) },
                  )}
                </span>
              ) : null}
              {payment.invoiceNumber ? (
                <span className="text-ink-soft">
                  {t("invoice", { number: payment.invoiceNumber })}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
