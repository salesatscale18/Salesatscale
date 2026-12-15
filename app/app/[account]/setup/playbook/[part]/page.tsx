import type { ReactNode } from "react";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { Icon } from "@/components/sas/icon";
import { appDb, requireAccount } from "@/lib/auth/account";
import { agentNameRows } from "@/lib/agent/core/names";
import { isPlaybookPart } from "@/lib/agent/playbook-parts";
import { flowEditEnabled } from "@/lib/agent/flow-edit";
import { HANDOFF_NOTICE_COOKIE, showHandoffNotice } from "@/lib/agent/handoff-notice";
import { unpaidRemindersOf } from "@/lib/orders/unpaid-reminders";
import { voiceLabAccess, voiceSettingsSummary } from "@/lib/voice/lab";
import { resolveVoiceSettings, versionModelId } from "@/lib/voice/settings";
import { t } from "@/lib/i18n";
import { loadPlaybook } from "../data";
import { PartShell } from "../shell";
import { AgentRows, CloseRows, LimitsRows, NeverRows } from "../part-rows";
import { AfterPart } from "../part-editors";
import { AsksRows, ObjectionsRows, OpeningRows } from "../list-rows";
import { AfterPreviewPanel, AgentPreview, OpeningPreview } from "../preview";
import { previewLanguages } from "../previews";
import { afterPreview } from "../after-preview";
import { readOpener } from "@/lib/agent/core/opener";
import { offersOf } from "@/lib/agent/offer-settings";
import { QUOTE_VALID_DAYS } from "@/lib/quotes/service";
import { OffersRows } from "../offers";
import { PricesQuoteSection } from "../prices-quote";
import { AGENT_SETTINGS, PRICES_QUOTE_SETTINGS, salesSettingsOf, salesSettingsWithTextsOf, settingTextsOf } from "@/lib/agent/sales-settings";
import { settingTextOf } from "@/lib/sales-core";
import { CHAT_QUESTIONS_PACKING } from "@/lib/agent/v2/said-settings";
import { AgentSettingsSection } from "../agent-settings";
import { takesCalls } from "@/lib/agent/service";

/** The notice cookie, or nothing outside a request (render tests). */
async function noticeCookie(): Promise<string | undefined> {
  try { return (await cookies()).get(HANDOFF_NOTICE_COOKIE)?.value; } catch { return undefined; }
}

/**
 * Setup · Playbook › one part (boards PlaybookAgent, PlaybookClose,
 * PlaybookLimits, PlaybookNever, PlaybookOpening2, PlaybookAsks,
 * PlaybookObjections, PlaybookOffers). Every part but After the order is read first, one row
 * edited at a time; After the order keeps its editor. Always the draft.
 * Sales plays and Conversation flow keep their own pages (plays/, flow/).
 */
export default async function PlaybookPartPage({ params, searchParams }: { params: Promise<{ account: string; part: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { account: slug, part } = await params;
  const sp = await searchParams;
  if (!isPlaybookPart(part) || part === "plays" || part === "flow") notFound();
  const access = await requireAccount(slug);
  const { account, user } = access;
  // Flow edits on (WP4): each step's questions are edited in Conversation flow; "What it asks" goes there.
  if (part === "asks" && flowEditEnabled()) redirect(`/app/${account.slug}/setup/playbook/flow`);
  const data = await loadPlaybook(access);
  const p = data.draft.playbook;
  const edit = typeof sp.edit === "string" ? sp.edit : null;
  const base = { slug: account.slug, hrefs: data.hrefs, edit };
  const saved = sp.saved ? <div className="sas-alert sas-alert--success" role="status"><Icon name="check-circle" /><span>{t("playbook.saved")}</span></div> : null;

  const langs = previewLanguages(account.languages);
  const opener = { agentName: p.agentName, agentNameLocal: p.agentNameLocal, agentNameAuto: p.agentNameAuto, agentGender: p.agentGender, opener: p.opener };
  const names = { tradeName: account.tradeName, tradeNameLocal: account.tradeNameLocal };
  let body;
  let preview: ReactNode = null;
  switch (part) {
    case "agent": {
      const rows = agentNameRows(p, data.nameLanguages);
      const asWritten = rows.filter((r) => r.tag === "as_written" && !r.own).map((r) => r.label);
      const model = versionModelId(data.draft.voiceSettings);
      const voice = voiceLabAccess(user) === "ok"
        ? { line: voiceSettingsSummary(resolveVoiceSettings(data.draft.voiceSettings, model), model), href: `${data.lab}?mode=voice&panel=voice` }
        : null;
      // How the agent writes: the said settings of the Agent screen (AGENT_SETTINGS), with "Write your own".
      const settings = salesSettingsWithTextsOf(p);
      const settingValues = Object.fromEntries(AGENT_SETTINGS.map((k) => [k, settings[k]]));
      const ownTexts = Object.fromEntries(AGENT_SETTINGS.flatMap((k) => {
        const own = settingTextOf((p as { settings?: unknown }).settings, settingTextsOf(p), k);
        return own === null ? [] : [[k, own]];
      }));
      body = (
        <>
          <AgentRows
            {...base} p={p} voice={voice}
            names={{ rows, source: p.agentName, notice: asWritten.length ? t("names.as_written_notice", { languages: asWritten.join(", ") }) : null, marketsHref: `${data.base}/markets` }}
          />
          <AgentSettingsSection slug={account.slug} values={settingValues} texts={ownTexts} standard={{ questions_per_message: CHAT_QUESTIONS_PACKING.one }} labHref={data.lab} takesCalls={takesCalls(account)} />
        </>
      );
      preview = <AgentPreview p={opener} account={names} langs={langs} />;
      break;
    }
    case "close": {
      // Prices and quote: the draft's sales settings in effect today (lib/sales-core/settings.ts), after How we present a quote.
      const settings = salesSettingsOf(p);
      const values = Object.fromEntries(PRICES_QUOTE_SETTINGS.map((k) => [k, settings[k]])) as Record<(typeof PRICES_QUOTE_SETTINGS)[number], string>;
      body = (
        <>
          <CloseRows {...base} p={p} />
          <PricesQuoteSection slug={account.slug} values={values} labHref={data.lab} />
        </>
      );
      break;
    }
    case "limits": {
      // O1: unknown questions no longer hand off; tell sellers whose hand-off rule still says so, until they dismiss it.
      const handOffNotice = showHandoffNotice(p.handOffWhen, await noticeCookie(), user.id) ? { playHref: `${data.hrefs.plays}/no_answer` } : null;
      body = <LimitsRows {...base} p={p} handOffNotice={handOffNotice} />;
      break;
    }
    case "never":
      body = <NeverRows {...base} p={p} />;
      break;
    case "opening": {
      const o = readOpener(p.opener);
      body = <OpeningRows {...base} p={p} />;
      preview = <OpeningPreview p={opener} account={names} langs={langs} topics={o.topics.map((x) => x.en || x.he || "")} defaultTopic={o.defaultTopic} />;
      break;
    }
    case "asks":
      body = <AsksRows {...base} p={p} orderFormHref={`${data.base}/setup/order-form`} budgetHref={flowEditEnabled() ? `${data.hrefs.flow}/understand` : null} takesCalls={takesCalls(account)} />;
      break;
    case "offers":
      body = <OffersRows {...base} offers={offersOf(p)} quoteValidDays={QUOTE_VALID_DAYS} />;
      break;
    case "objections": {
      const prefill = typeof sp.words === "string" ? sp.words.slice(0, 200) : null;
      body = <ObjectionsRows {...base} p={p} prefill={prefill} />;
      break;
    }
    case "after":
      body = <AfterPart {...base} p={p} liveUnpaid={unpaidRemindersOf(data.live?.playbook ?? null)} key={JSON.stringify(unpaidRemindersOf(p))} />;
      preview = <AfterPreviewPanel data={afterPreview(p, account, langs)} langs={langs} />;
      break;
  }
  return <PartShell data={data} part={part} notice={saved} preview={preview}>{body}</PartShell>;
}
