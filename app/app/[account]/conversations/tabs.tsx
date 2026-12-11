import { t } from "@/lib/i18n";

/** The two views of Conversations: the inbox and the Quality summary (WP4). Plain links, the Orders tabs' pattern. */
export function ConversationTabs({ slug, current }: { slug: string; current: "inbox" | "quality" }) {
  const base = `/app/${slug}/conversations`;
  return (
    <nav aria-label={t("quality.tabs")} className="sas-tabs sas-conv-tabs">
      <a className="sas-tab" href={base} aria-current={current === "inbox" ? "page" : undefined} data-tab="inbox">{t("quality.tab.inbox")}</a>
      <a className="sas-tab" href={`${base}/quality`} aria-current={current === "quality" ? "page" : undefined} data-tab="quality">{t("quality.tab.quality")}</a>
    </nav>
  );
}
