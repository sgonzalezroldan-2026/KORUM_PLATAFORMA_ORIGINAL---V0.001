import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  getFormatter,
  getTranslations,
  setRequestLocale,
} from "next-intl/server";
import { BiInitiativesTables } from "@/components/admin/bi-initiatives-tables";
import { OrgCategories } from "@/components/admin/org-categories";
import { OrgDirectEmail } from "@/components/admin/org-direct-email";
import { OrgDirectMessages } from "@/components/admin/org-direct-messages";
import { OrgImages } from "@/components/admin/org-images";
import { OrgInvoices } from "@/components/admin/org-invoices";
import { OrgKybReview } from "@/components/admin/org-kyb-review";
import { OrgSeats } from "@/components/admin/org-seats";
import { OrgStanding } from "@/components/admin/org-standing";
import { ScrollToHash } from "@/components/ui/scroll-to-hash";
import { OrgBlockedModel182 } from "@/components/admin/org-blocked-model182";
import { OrgTariffsForm } from "@/components/admin/org-tariffs-form";
import { GoalCapForm } from "@/components/admin/goal-cap-form";
import { ExemptSlotsForm } from "@/components/admin/exempt-slots-form";
import { OrgGatewayRatesForm } from "@/components/admin/org-gateway-rates-form";
import { OrgRefundFeeForm } from "@/components/admin/org-refund-fee-form";
import { OrgDebtRulesForm } from "@/components/admin/org-debt-rules-form";
import { Block } from "@/components/admin/entity-action";
import { BreachDebtForm } from "@/components/admin/breach-debt-form";
import { KorumPaymentsAdmin } from "@/components/admin/korum-payments-admin";
import { KorumServicesAdmin } from "@/components/admin/korum-services-admin";
import { RevenueSourcesChart } from "@/components/admin/revenue-sources-chart";
import { CurrencyText } from "@/components/ui/currency-text";
import { fiscalAddressOf } from "@/core/onboarding/fiscal-address";
import { Link } from "@/i18n/navigation";
import type { Locale } from "@/i18n/routing";
import { requireSuperadminAccess } from "@/lib/auth/guards";
import { getPrisma } from "@/lib/prisma";
import { getOrganization360 } from "@/repositories/console.repository";
import { getOrganizationReferrals } from "@/repositories/referral-admin.repository";
import {
  loadKorumPaymentsForAdmin,
  loadServiceRequests,
} from "@/services/admin/korum-services.service";
import { blockedCopyAllows } from "@/repositories/tenant-guard";
import { loadEntityImages } from "@/services/admin/entity-images.service";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: Locale }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "admin.org360" });
  return { title: t("metaTitle") };
}

function Fact({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 border-b border-patio-rule py-1.5 last:border-0">
      <dt className="text-ink-soft">{label}</dt>
      <dd className="font-bold">{children}</dd>
    </div>
  );
}

/**
 * Ficha 360º de una entidad (Sprint 5.2, `sa-sub-crm` / `renderSchoolCRM360`): su titular legal, la revisión del KYB y de la Ley 49/2002, las personas que
 * firman, sus tarifas y categorías propias, sus facturas Veri*factu y lo que aporta a KORUM (gráfico de 6 fuentes y tabla ordenable de sus iniciativas, con
 * el mismo pop-up ejecutivo que la portada). Abrirla queda en la auditoría (`superadmin.access`). Desde el Sprint 5.20c4, los servicios de KORUM que se le piden.
 */
export default async function AdminOrganizationPage({
  params,
}: {
  params: Promise<{ locale: Locale; orgId: string }>;
}) {
  const { locale, orgId } = await params;
  setRequestLocale(locale);
  const { actor } = await requireSuperadminAccess(locale);
  const view = await getOrganization360(getPrisma(), actor, orgId);
  if (!view) notFound();
  // Con las recomendaciones (Sprint 5.25c).
  const [t, format, services, korumPayments, images, referrals, tReferrals] = await Promise.all([
    getTranslations({ locale, namespace: "admin.org360" }),
    getFormatter({ locale }),
    loadServiceRequests(getPrisma(), view.organization.id),
    loadKorumPaymentsForAdmin(getPrisma(), view.organization.id),
    loadEntityImages(getPrisma(), view.organization.id),
    getOrganizationReferrals(getPrisma(), actor, view.organization.id),
    getTranslations({ locale, namespace: "admin.referrals" }),
  ]);
  const { organization } = view;
  const raisedCents = view.business.initiatives.reduce(
    (total, row) => total + row.raisedCents,
    0,
  );
  const date = (iso: string) =>
    format.dateTime(new Date(iso), {
      dateStyle: "medium",
      timeZone: "Europe/Madrid",
    });
  // Copia bloqueada de una entidad cerrada (Sprint 5.10d): abierta por esta persona en las últimas 24 horas, para entregar su Modelo 182.
  const copyOpen = organization.archived
    ? await blockedCopyAllows(getPrisma(), actor.userId, organization.id)
    : false;
  const thisYear = new Date().getUTCFullYear();
  const recentYears = [thisYear - 1, thisYear - 2, thisYear - 3, thisYear - 4];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8">
      <div className="flex flex-col gap-2">
        <Link
          href="/admin/entidades"
          className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline"
        >
          {t("back")}
        </Link>
        <h1
          className="font-corp text-3xl font-extrabold text-varsity-navy"
          data-testid="org-title"
        >
          {`${organization.name} (${organization.province})`}
        </h1>
        <p className="text-ink-soft">
          {t(`medal.${organization.medalRank}`)}
          {" · "}
          <span className="font-mono">{organization.walletId}</span>
          {organization.archived ? ` · ${t("archived")}` : ""}
        </p>
        <nav aria-label={t("nav.label")} className="flex flex-wrap gap-2">
          {(
            [
              "titular",
              "kyb",
              "firmas",
              "situacion",
              "tarifas",
              "meta-maxima",
              "categorias",
              "servicios-korum",
              "imagenes",
              "facturas",
              "recomendaciones",
              "contacto",
              "negocio",
            ] as const
          ).map((anchor) => (
            <a
              key={anchor}
              href={`#${anchor}`}
              className="inline-flex min-h-11 items-center rounded-full border-2 border-varsity-navy/30 px-4 font-semibold text-varsity-navy hover:bg-varsity-navy/5"
            >
              {anchor === "recomendaciones" ? tReferrals("blockTitle") : t(`nav.${anchor}`)}
            </a>
          ))}
        </nav>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Block id="titular" title={t("holder.title")} hint={t("holder.hint")}>
          <dl className="text-sm" data-testid="holder-facts">
            <Fact label={t("holder.legalName")}>{organization.legalName}</Fact>
            <Fact label={t("holder.legalForm")}>
              {t(
                `legalForm.${organization.legalForm}` as "legalForm.OTHER_NONPROFIT",
              )}
            </Fact>
            <Fact label={t("holder.vertical")}>
              {t(`vertical.${organization.vertical}` as "vertical.SCHOOL")}
            </Fact>
            <Fact label={t("holder.fiscalAddress")}>
              {fiscalAddressOf(organization) ?? t("holder.none")}
            </Fact>
            <Fact label={t("holder.cif")}>
              {organization.cif ?? t("holder.none")}
            </Fact>
            <Fact label={t("holder.iban")}>
              {organization.ibanHint ?? t("holder.none")}
            </Fact>
            <Fact label={t("holder.destination")}>
              {organization.splitConfigured
                ? t("holder.destinationYes")
                : t("holder.destinationNo")}
            </Fact>
            <Fact label={t("holder.ley49")}>
              {!organization.ley49
                ? t("holder.ley49No")
                : organization.ley49VerifiedAt
                  ? t("holder.ley49Verified", {
                      date: date(organization.ley49VerifiedAt),
                    })
                  : t("holder.ley49Pending")}
            </Fact>
            <Fact label={t("holder.closed")}>
              {t("holder.closedValue", {
                year: organization.completedThisYear,
                historical: organization.completedHistorical,
              })}
            </Fact>
            <Fact label={t("holder.sponsors")}>
              {t("holder.sponsorsValue", {
                active: organization.activeSponsorsCount,
                historical: organization.historicalSponsorsCount,
              })}
            </Fact>
            <Fact label={t("holder.raised")}>
              <CurrencyText cents={raisedCents} />
            </Fact>
          </dl>
        </Block>

        <Block id="kyb" title={t("kyb.title")} hint={t("kyb.hint")}>
          <OrgKybReview
            organization={organization}
            documents={view.documents}
          />
        </Block>
      </div>

      <Block id="firmas" title={t("seats.title")} hint={t("seats.hint")}>
        <OrgSeats
          seats={view.seats}
          handover={view.handover}
          signatureMode={organization.signatureMode}
        />
      </Block>

      <Block
        id="situacion"
        title={t("standing.title")}
        hint={t("standing.hint")}
      >
        <OrgStanding
          organizationId={organization.id}
          orgSlug={organization.slug}
          standing={view.standing}
          copyOpen={copyOpen}
          model182={
            <OrgBlockedModel182
              orgSlug={organization.slug}
              years={recentYears}
            />
          }
        />
      </Block>

      <Block
        id="deuda-manual"
        title={t("breach.title")}
        hint={t("breach.hint")}
      >
        {organization.archived ? (
          <p className="text-ink-soft">{t("reason.ARCHIVED")}</p>
        ) : (
          <BreachDebtForm
            organizationId={organization.id}
            candidates={view.breachCandidates}
          />
        )}
      </Block>

      <Block
        id="servicios-korum"
        title={t("korumServices.title")}
        hint={t("korumServices.hint")}
      >
        <KorumServicesAdmin
          organizationId={organization.id}
          archived={organization.archived}
          services={services.map((service) => ({
            id: service.id,
            reference: service.reference,
            concept: service.concept,
            baseCents: service.baseCents,
            vatCents: service.vatCents,
            totalCents: service.totalCents,
            status: service.status,
            createdAt: service.createdAt.toISOString(),
            closedAt:
              (service.paidAt ?? service.withdrawnAt)?.toISOString() ?? null,
            withdrawExplanation: service.withdrawExplanation,
            withdrawnOnClose: service.withdrawnOnClose,
            chargedBackOnClose: service.chargedBackOnClose,
            paymentPending: service.paymentPending,
          }))}
        />
        <KorumPaymentsAdmin payments={korumPayments} locale={locale} />
      </Block>

      <div className="grid gap-6 lg:grid-cols-2">
        <Block id="tarifas" title={t("tariffs.title")} hint={t("tariffs.hint")}>
          <OrgTariffsForm
            organizationId={organization.id}
            customRules={view.customRules}
            tariffs={view.tariffs}
            globalTariffs={view.globalTariffs}
            courseKept={view.courseKept}
            gateway={view.gateway}
          />
        </Block>
        <Block
          id="categorias"
          title={t("categories.title")}
          hint={t("categories.hint")}
        >
          <OrgCategories
            organizationId={organization.id}
            categories={view.categories}
          />
        </Block>
      </div>

      <Block
        id="meta-maxima"
        title={t("goalCap.title")}
        hint={t("goalCap.hint")}
      >
        {organization.archived ? (
          <p className="text-ink-soft">{t("reason.ARCHIVED")}</p>
        ) : (
          <GoalCapForm
            scope="ORGANIZATION"
            organizationId={organization.id}
            currentCents={view.goalCap.ownCents}
            globalCents={view.goalCap.globalCents}
          />
        )}
      </Block>

      <div className="grid gap-6 lg:grid-cols-2">
        <Block
          id="campanas-al-0"
          title={t("exemptSlots.title")}
          hint={t("exemptSlots.hint")}
        >
          {organization.archived ? (
            <p className="text-ink-soft">{t("reason.ARCHIVED")}</p>
          ) : (
            <ExemptSlotsForm
              scope="ORGANIZATION"
              organizationId={organization.id}
              current={view.exemptSlots.ownCap}
              globalCap={view.exemptSlots.globalCap}
              usedCount={view.exemptSlots.usedCount}
            />
          )}
        </Block>
        <Block
          id="pasarela"
          title={t("gatewayRates.title")}
          hint={t("gatewayRates.hint")}
        >
          {organization.archived ? (
            <p className="text-ink-soft">{t("reason.ARCHIVED")}</p>
          ) : (
            <OrgGatewayRatesForm
              organizationId={organization.id}
              own={view.gatewayRates.own}
              global={view.gatewayRates.global}
            />
          )}
        </Block>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Block
          id="coste-devolucion"
          title={t("refundFeeOwn.title")}
          hint={t("refundFeeOwn.hint")}
        >
          {organization.archived ? (
            <p className="text-ink-soft">{t("reason.ARCHIVED")}</p>
          ) : (
            <OrgRefundFeeForm
              organizationId={organization.id}
              ownCents={view.refundFee.ownCents}
              globalCents={view.refundFee.globalCents}
            />
          )}
        </Block>
        <Block
          id="umbrales-deuda"
          title={t("debtRulesOwn.title")}
          hint={t("debtRulesOwn.hint")}
        >
          {organization.archived ? (
            <p className="text-ink-soft">{t("reason.ARCHIVED")}</p>
          ) : (
            <OrgDebtRulesForm
              organizationId={organization.id}
              own={view.debtRules.own}
              global={view.debtRules.global}
            />
          )}
        </Block>
      </div>

      <ScrollToHash targetId="imagenes" />
      <Block id="imagenes" title={t("images.title")} hint={t("images.hint")}>
        <OrgImages organizationId={organization.id} images={images} />
      </Block>

      <Block
        id="facturas"
        title={t("invoices.title")}
        hint={t("invoices.hint")}
      >
        <OrgInvoices invoices={view.invoices} locale={locale} />
      </Block>

      <Block id="recomendaciones" title={tReferrals("blockTitle")} hint={tReferrals("blockHint")}>
        <dl className="max-w-xl">
          <Fact label={tReferrals("code")}>
            <span className="tabular-nums">{referrals.code}</span>
          </Fact>
          <Fact label={tReferrals("referredByLabel")}>
            {referrals.referredBy ? (
              <Link href={`/admin/entidades/${referrals.referredBy.referrerId}`} className="inline-flex min-h-11 items-center underline">
                {referrals.referredBy.referrerName}
              </Link>
            ) : (
              tReferrals("nobody")
            )}
          </Fact>
          <Fact label={tReferrals("referredLabel")}>
            {referrals.referred.length === 0 ? (
              tReferrals("nobody")
            ) : (
              <ul className="flex flex-col items-end gap-1">
                {referrals.referred.map((row) => (
                  <li key={row.id}>
                    <Link href={`/admin/entidades/${row.referredId}`} className="inline-flex min-h-11 items-center underline">
                      {row.referredName}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Fact>
        </dl>
      </Block>

      <Block
        id="contacto"
        title={t("directEmail.title")}
        hint={t("directEmail.hint")}
      >
        <OrgDirectEmail
          organizationId={organization.id}
          organizationName={organization.name}
          disabled={organization.archived}
        />
        <OrgDirectMessages messages={view.directMessages} locale={locale} />
      </Block>

      <Block
        id="negocio"
        title={t("business.title", { name: organization.name })}
        hint={t("business.hint")}
      >
        <RevenueSourcesChart
          real={view.business.real}
          projection={view.business.projection}
        />
        <BiInitiativesTables
          rows={view.business.initiatives}
          truncated={view.business.truncated}
          showTop10={false}
        />
      </Block>
    </div>
  );
}
