import { Suspense } from "react";
import { asc, eq } from "drizzle-orm";
import { agentVersions } from "@/db/schema";
import { Icon } from "@/components/sas/icon";
import { appDb, requireAccount } from "@/lib/auth/account";
import { seesPlatformDetails } from "@/lib/auth/display";
import { t } from "@/lib/i18n";
import { readViewerZone } from "@/lib/viewer-zone-server";
import { parseQualityFilter, qualityReport, type QualityFilter } from "@/lib/adherence/summary";
import { QualityFrame, QualityResults, qualityHref, type QualityVersion } from "./results";

type Search = Record<string, string | string[] | undefined>;

/**
 * Conversations › Quality (monitoring design §3c, WP4): the adherence checks counted over the latest conversations
 * that match the filter. Access: the same as the inbox (requireAccount: signed in, a member of the account or a super
 * admin acting as, else not found); platform staff also see the technical ids. The checks run on this page only,
 * inside a Suspense boundary, so the tabs and filters show at once and no other page waits for them. No model call.
 */
export default async function QualityPage({ params, searchParams }: { params: Promise<{ account: string }>; searchParams: Promise<Search> }) {
  const { account: slug } = await params;
  const sp = await searchParams;
  const access = await requireAccount(slug);
  const { account } = access;
  const filter = parseQualityFilter(sp);
  const zone = (await readViewerZone()) ?? account.timezone;
  const versions: QualityVersion[] = await appDb.select({ id: agentVersions.id, version: agentVersions.version, status: agentVersions.status })
    .from(agentVersions).where(eq(agentVersions.accountId, account.id)).orderBy(asc(agentVersions.version));
  const base = `/app/${account.slug}/conversations/quality`;

  return (
    <QualityFrame slug={account.slug} filter={filter} versions={versions}>
      <Suspense key={JSON.stringify(filter)} fallback={<p className="sas-small sas-quality__loading" role="status">{t("quality.loading")}</p>}>
        <QualityBody accountId={account.id} slug={account.slug} filter={filter} zone={zone} platform={seesPlatformDetails(access)} base={base} />
      </Suspense>
    </QualityFrame>
  );
}

async function QualityBody({ accountId, slug, filter, zone, platform, base }: {
  accountId: string; slug: string; filter: QualityFilter; zone: string | null; platform: boolean; base: string;
}) {
  try {
    const report = await qualityReport(appDb, accountId, filter, { zone, staff: platform });
    return <QualityResults report={report} slug={slug} zone={zone} platform={platform} fromHref={(day) => qualityHref(base, { ...filter, from: day })} />;
  } catch (e) {
    console.error("[quality] report failed", e instanceof Error ? e.name : "error");
    return (
      <div className="sas-empty" style={{ border: 0 }} role="alert">
        <span className="sas-empty__icon sas-empty__icon--danger"><Icon name="x-circle" /></span>
        <strong>{t("quality.failed")}</strong>
      </div>
    );
  }
}
