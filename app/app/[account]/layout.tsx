import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import { SasRoot } from "@/components/sas/root";
import { SideNavForPath } from "@/components/sas/side-nav-client";
import { Banner } from "@/components/sas/record";
import { appDb, requireAccount } from "@/lib/auth/account";
import { needsYouCountForRequest } from "@/lib/overview/service";
import { setupProgress } from "@/lib/overview/setup";
import { runningRun } from "@/lib/pipeline/service";
import { AnalysisNotice } from "@/components/sas/analysis-notice";
import { spendStateForRequest, spendTexts } from "@/lib/ai/usage";
import { Icon } from "@/components/sas/icon";
import { initials, personName } from "@/lib/auth/display";
import { t } from "@/lib/i18n";
import { resumeAccountAction } from "@/app/sadmin/accounts/actions";
import { ViewerZoneCookie } from "@/components/sas/viewer-zone-cookie";
import { practiceRoomOn } from "@/lib/practice/access";
import { AssistantPanel } from "@/components/sas/assistant/panel";
import { AssistantLauncher } from "@/components/sas/assistant/launcher";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { robots: { index: false, follow: false } };

/** Seller workspace shell. Access is decided server-side by requireAccount (member or acting-as super admin). */
export default async function AccountLayout({ children, params }: { children: ReactNode; params: Promise<{ account: string }> }) {
  const { account: slug } = await params;
  const access = await requireAccount(slug);
  const { account, user, actingAs } = access;
  // Setup progress shows in the side menu until the account is live.
  const [listed, spend, progress, analysis] = await Promise.all([
    needsYouCountForRequest(appDb, account.id),
    spendStateForRequest(appDb, account.id),
    account.status === "live" ? null : setupProgress(appDb, account),
    // A source analysis going on: the on-screen notice (bottom corner, every page).
    runningRun(appDb, account.id),
  ]);
  // The spend warning is one more "Needs you" item (shown at the top of the Overview list).
  const spendAlert = spend && spend.state !== "ok" ? spend : null;
  const needsYouCount = listed + (spendAlert ? 1 : 0);
  const spendText = spendAlert ? spendTexts(spendAlert) : null;

  return (
    <SasRoot tone="seller">
      {/* The viewer's own time zone, for scheduled moments on seller pages (lib/viewer-zone.ts). */}
      <ViewerZoneCookie />
      <div className="sas-shell sas-shell--seller">
        <SideNavForPath
          mode="seller"
          basePath={`/app/${account.slug}`}
          accountName={account.tradeName}
          user={{ name: personName(user), initials: initials(user), role: actingAs ? t("settings.users.platform_acting") : undefined }}
          counts={needsYouCount ? { overview: { value: needsYouCount, tone: "human" } } : undefined}
          setup={progress ? { done: [...progress] } : undefined}
          // Feature items (Simulation room): from the account row; each such page checks the switch again.
          features={practiceRoomOn(account) ? ["practice"] : []}
        />
        {/* Banners come first: the top row on a phone (above the menu bar), above the page on wide screens. */}
        {actingAs || account.status === "paused" || spendAlert ? (
          <div className="sas-shell__banners">
          {actingAs ? (
            <Banner
              kind="acting"
              action={<a className="sas-btn sas-btn--sm" href={`/sadmin/accounts/${account.id}`}>{t("banner.acting.exit")}</a>}
            >
              {t("banner.acting", { account: account.tradeName })}
            </Banner>
          ) : null}
          {account.status === "paused" ? (
            actingAs ? (
              <Banner
                kind="paused"
                action={
                  <form action={resumeAccountAction}>
                    <input type="hidden" name="accountId" value={account.id} />
                    <button type="submit" className="sas-btn sas-btn--secondary sas-btn--sm">{t("admin.accounts.resume")}</button>
                  </form>
                }
              >
                {t("access.paused.admin")}
              </Banner>
            ) : (
              <Banner kind="paused">{t("access.paused.seller")}</Banner>
            )
          ) : null}
          {spendAlert && spendText ? (
            <div className="sas-banner sas-banner--paused" role="status">
              <Icon name="alert-triangle" />
              <span className="sas-banner__text">
                {spendAlert.state === "capped"
                  ? t("spend.banner.capped", { used: spendText.used, cap: spendText.cap })
                  : t("spend.banner.warn", { used: spendText.used, cap: spendText.cap, percent: spendText.percent ?? 80 })}
              </span>
              <a className="sas-btn sas-btn--secondary sas-btn--sm" href={`/app/${account.slug}/settings`}>{t("spend.banner.action")}</a>
            </div>
          ) : null}
          </div>
        ) : null}
        <div className="sas-shell__main">
          {children}
        </div>
      </div>
      <AnalysisNotice base={`/app/${account.slug}`} running={!!analysis} />
      {/* The assistant: one small launcher on every page, and its panel, open while the URL has ?talk=<scope>. */}
      <Suspense fallback={null}><AssistantLauncher slug={account.slug} /></Suspense>
      <Suspense fallback={null}><AssistantPanel slug={account.slug} /></Suspense>
    </SasRoot>
  );
}
