/**
 * The test lab's side panel (owner-approved design, 4 Dec 2026, with the UX sign-off's changes): foldable sections in
 * a fixed order, the default open state before and during a call, each section's closed summary, and the
 * differs-from-live dot in This version. Rendered on the server (react-dom/server), as the page renders it first.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import type { Playbook } from "@/db/schema";
import { t } from "@/lib/i18n";
import { LabPanel, LabTraceList, VersionFacts, VersionSummary } from "@/app/app/[account]/setup/test-lab/lab-panel";
import {
  traceItems, traceSummary,
  applyStored, callSummary, dealSummary, defaultOpen, foldStoreKey, recentLength, recentSummary, sectionsFor, versionFacts, versionPill,
  versionsSummary, versionSummary, type PanelVersion,
} from "@/app/app/[account]/setup/test-lab/panel-facts";

const playbook = (over: Partial<Playbook> = {}): Playbook => ({
  agentName: "Maya", goal: "", tone: "", outcomes: { orderForm: true, bankTransfer: false, meeting: false }, fields: [],
  objections: [{ objection: "Too expensive", answer: "It pays for itself." }], maxDiscountBp: 0, offerMeetingWhen: "", handOffWhen: "", neverDo: [],
  ...over,
});
const GEMINI = "google/gemini-3.8-live";
const live: PanelVersion = {
  id: "live", version: 4, status: "live", effort: "medium", playbook: playbook(),
  voiceSettings: { model: GEMINI, voice: "Zephyr", salesProfile: "consultative", agentPicture: "avatar4" },
};
const draft: PanelVersion = {
  ...live, id: "draft", version: 5, status: "draft",
  playbook: playbook({ plays: { too_expensive: { own: { when: "w", do: ["d"], example: "e", notThis: "n" } }, competitor: { own: { when: "w", do: ["d"], example: "e", notThis: "n" } } } }),
  voiceSettings: { ...live.voiceSettings, salesProfile: "energetic" },
};
const facts = (version: PanelVersion, against: PanelVersion | null, voice = true) => versionFacts({
  version, live: against, voice, modelId: (v) => v.voiceSettings?.model ?? GEMINI, maxSec: () => 360,
  priceLists: [{ name: "Israel prices", live: true, draft: false }], catalogItems: 3,
});
// The pill's label (lib/agent/version-label.ts): the version's name (changeNote) and save day.
const day = (d: Date) => `${d.getUTCDate()} Dec`;
const labelled = (v: PanelVersion, changeNote: string | null, updatedAt = new Date("2026-12-04T10:00:00Z")) => ({ ...v, changeNote, updatedAt });
const sections = (html: string) => [...html.matchAll(/data-lab-section="(\w+)"/g)].map((m) => m[1]);
const expanded = (html: string) => Object.fromEntries([...html.matchAll(/data-lab-section="(\w+)"[\s\S]*?aria-expanded="(true|false)"/g)].map((m) => [m[1], m[2] === "true"]));
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");

const panel = (phase: "before" | "during", test?: { summary: string; body: ReactNode }) => renderToStaticMarkup(
  <LabPanel
    phase={phase}
    test={test}
    version={{ pill: versionPill(labelled(draft, null), day), summary: <VersionSummary {...versionSummary(facts(draft, live), 1)} />, body: <p>version body</p> }}
    call={{ summary: callSummary({ status: "ended", durationSec: 75, cost: "₪0.14" }), body: <p>call body</p> }}
    deal={{ summary: dealSummary(2, 8, "Create the quote"), body: <p>deal body</p>, className: "lab-deal lab-deal--side", data: { "data-deal-card": "side" } }}
    recent={{ title: "Recent test calls", summary: recentSummary({ when: "12 min ago", version: 5, length: recentLength({ durationSec: 75 }) }, "No test calls yet."), body: <p>recent body</p> }}
    versions={{ summary: versionsSummary([draft, live, { version: 3, status: "retired" }, { version: 2, status: "retired" }]), body: <p>versions body</p> }}
  />,
);

describe("test lab side panel: sections and order", () => {
  it("during a call: This version, This call, Deal state, Recent, Versions, each a panel with a real disclosure button", () => {
    const html = panel("during");
    expect(sections(html)).toEqual(["version", "call", "deal", "recent", "versions"]);
    for (const id of sections(html)) {
      const button = new RegExp(`data-lab-section="${id}"[^>]*>\\s*<h2 class="lab-fold__h"><button type="button" id="([^"]+)" class="lab-fold__btn" aria-expanded="(?:true|false)" aria-controls="([^"]+)"`).exec(html);
      expect(button, id).not.toBeNull();
      expect(html).toContain(`<div id="${button![2]}" class="lab-fold__body"`);
    }
    // Deal state keeps its data attribute (the side copy; the one under the chat shows when the columns stack).
    expect(html).toMatch(/class="sas-panel lab-fold lab-deal lab-deal--side"[^>]*data-lab-section="deal"[^>]*data-deal-card="side"/);
    expect(text(html)).toContain("This versionv5 · Draft");
  });

  it("before a call: This call and Deal state are not shown at all (UX sign-off, item 1)", () => {
    const html = panel("before");
    expect(sections(html)).toEqual(["version", "recent", "versions"]);
    expect(html).not.toContain("call body");
    expect(html).not.toContain("deal body");
    expect(sectionsFor("during", { call: false, deal: true, test: false })).toEqual(["version", "deal", "recent", "versions"]);
  });

  it("Test this agent (FLOW_TEST_ENABLED): its own section right after This version, closed by default; absent without it", () => {
    expect(sectionsFor("before", { call: true, deal: true, test: true })).toEqual(["version", "test", "recent", "versions"]);
    expect(sectionsFor("during", { call: true, deal: true, test: true })).toEqual(["version", "test", "call", "deal", "recent", "versions"]);
    expect(sectionsFor("before", { call: true, deal: true, test: false })).toEqual(["version", "recent", "versions"]);
    expect(sectionsFor("during", { call: true, deal: true, test: false })).toEqual(["version", "call", "deal", "recent", "versions"]);
    expect(defaultOpen("before").test).toBe(false);
    expect(defaultOpen("during").test).toBe(false);
    const test = { summary: "Not tested yet", body: <p>test body</p> };
    const before = panel("before", test);
    expect(sections(before)).toEqual(["version", "test", "recent", "versions"]);
    expect(expanded(before)).toEqual({ version: true, test: false, recent: true, versions: false });
    expect(before).toMatch(/class="lab-fold__body" hidden=""><p>test body/);
    const during = panel("during", test);
    expect(sections(during)).toEqual(["version", "test", "call", "deal", "recent", "versions"]);
    expect(expanded(during)).toEqual({ version: false, test: false, call: true, deal: true, recent: false, versions: false });
    // Without it (FLOW_TEST_ENABLED off) the panel is exactly as before.
    expect(panel("during", undefined)).toBe(panel("during"));
    expect(panel("during")).not.toContain("data-lab-section=\"test\"");
  });
});

describe("test lab side panel: default open state", () => {
  it("before a call: This version and Recent open; the rest closed (their bodies hidden)", () => {
    const html = panel("before");
    expect(expanded(html)).toEqual({ version: true, recent: true, versions: false });
    expect(html).toMatch(/version body/);
    expect(html).toMatch(/class="lab-fold__body" hidden=""><p>versions body/);
  });

  it("a conversation or call shown: This call and Deal state open; This version, Recent and Versions closed", () => {
    const html = panel("during");
    expect(expanded(html)).toEqual({ version: false, call: true, deal: true, recent: false, versions: false });
    expect(html).toMatch(/class="lab-fold__body" hidden=""><p>version body/);
    expect(html).toMatch(/class="lab-fold__body"><p>call body/);
  });

  it("phone width: every section starts closed; remembered choices are per phase and override the defaults", () => {
    expect(Object.values(defaultOpen("before", true)).some(Boolean)).toBe(false);
    expect(Object.values(defaultOpen("during", true)).some(Boolean)).toBe(false);
    expect(foldStoreKey("before")).not.toBe(foldStoreKey("during"));
    // A choice made during a call lives under "during": the next call's start ("before") is its own set.
    expect(applyStored(defaultOpen("during"), JSON.stringify({ version: true, deal: false }))).toMatchObject({ version: true, call: true, deal: false });
    expect(applyStored(defaultOpen("before"), null)).toEqual(defaultOpen("before"));
    // Anything unreadable falls back to the defaults.
    expect(applyStored(defaultOpen("before"), "{not json")).toEqual(defaultOpen("before"));
    expect(applyStored(defaultOpen("before"), JSON.stringify({ version: "yes", recent: false }))).toEqual({ ...defaultOpen("before"), recent: false });
  });

  it("a stored choice saved before Test this agent existed (no \"test\" key) keeps every other choice; test takes its default", () => {
    const old = JSON.stringify({ version: false, call: false, deal: true, recent: true, versions: true });
    expect(applyStored(defaultOpen("before"), old)).toEqual({ version: false, test: false, call: false, deal: true, trace: false, recent: true, versions: true });
    expect(applyStored(defaultOpen("during"), old)).toEqual({ version: false, test: false, call: false, deal: true, trace: false, recent: true, versions: true });
    expect(applyStored(defaultOpen("before"), JSON.stringify({ test: true }))).toEqual({ ...defaultOpen("before"), test: true });
  });
});

describe("test lab side panel: This version's pill and the voice settings lines use the shared version label", () => {
  it("draft, named draft, live and saved versions", () => {
    expect(versionPill(labelled(draft, null), day)).toBe("v5 · Draft");
    expect(versionPill(labelled(draft, "Value-first pricing"), day)).toBe("v5 · Value-first pricing · Draft");
    expect(versionPill(labelled(live, "Value-first pricing", new Date("2026-12-02T10:00:00Z")), day)).toBe("v4 · Value-first pricing · 2 Dec · Live");
    expect(versionPill(labelled({ ...live, id: "old", version: 3, status: "retired" }, null, new Date("2026-12-01T10:00:00Z")), day)).toBe("v3 · 1 Dec");
  });

  it("the pill carries the full label as its title (a long name is cut with an ellipsis)", () => {
    const html = renderToStaticMarkup(
      <LabPanel phase="before" version={{ pill: versionPill(labelled(live, "Value-first pricing"), day), summary: "s", body: null }} call={null} deal={null} recent={{ title: "Recent", summary: "r", body: null }} versions={{ summary: "v", body: null }} />,
    );
    expect(html).toContain('data-lab-version-pill="" title="v4 · Value-first pricing · 4 Dec · Live">v4 · Value-first pricing · 4 Dec · Live</span>');
  });

  it("the voice settings panel's meta line and saved alert take the label", () => {
    expect(t("voice.settings.meta", { version: versionPill(labelled(draft, "Calmer voice"), day) })).toBe("Agent v5 · Calmer voice · Draft · English");
    expect(t("voice.settings.saved", { version: versionPill(labelled(draft, null), day) })).toBe("Voice settings saved in v5 · Draft.");
  });
});

describe("test lab side panel: summaries", () => {
  it("each closed line is one line and says the state at a glance", () => {
    const html = panel("during");
    const sums = [...html.matchAll(/<span class="sas-small lab-fold__sum" data-lab-summary="">([\s\S]*?)<\/span>(?=<\/span><svg)/g)].map((m) => text(m[1]));
    expect(sums).toEqual([
      "Zephyr · Energetic seller · Avatar 4 · 1 change from live",
      "Ended · 1:15 · ₪0.14",
      "2 of 8 known · next: Create the quote",
      "Last: 12 min ago · v5 · 1:15",
      "v5 draft · v4 live · 2 saved",
    ]);
    // "N changes from live" is primary (not a warning colour); the voice model stays out of the closed line.
    expect(html).toContain('<span class="lab-fold__sumparts">Zephyr · Energetic seller · Avatar 4</span><span class="lab-fold__changes" data-lab-changes=""> · 1 change from live</span>');
    expect(text(html)).not.toContain("Gemini");
  });

  it("no call yet, a call on now, a chat's length, nothing recent, no versions, a live version with no draft", () => {
    expect(callSummary({ status: null })).toBe("No call yet");
    expect(callSummary({ status: "on" })).toBe("In progress");
    expect(recentSummary({ when: "2 h ago", version: 4, length: recentLength({ messages: 6 }) }, "x")).toBe("Last: 2 h ago · v4 · 6 messages");
    expect(recentLength({ messages: 1 })).toBe("1 message");
    expect(recentSummary(null, "No test chats yet.")).toBe("No test chats yet.");
    expect(versionsSummary([])).toBe("No versions yet");
    expect(dealSummary(0, 3, null)).toBe("0 of 3 known");
    // The live version itself: no "changes from live"; no sales profile set: not named.
    const plain = versionSummary(facts({ ...live, voiceSettings: { model: GEMINI, voice: "Zephyr" } }, null), null);
    expect(plain).toEqual({ parts: ["Zephyr", "Sparkle"], changes: null });
    // Whoever has no voice calls: chat replies and the price list.
    expect(versionSummary(facts(draft, live, false), 3)).toEqual({ parts: ["Chat replies: Balanced", "Israel prices · Live"], changes: "3 changes from live" });
  });
});

describe("test lab side panel: This version's body and the differs-from-live dot", () => {
  const html = renderToStaticMarkup(<VersionFacts groups={facts(draft, live)} initials="ZA" brandColor="#123456" />);
  const row = (key: string) => new RegExp(`<div class="lab-facts__row" data-fact="${key}"[^>]*>[\\s\\S]*?</dd></div>`).exec(html)?.[0] ?? "";

  it("groups with uppercase labels: Playbook, Voice, Chat and prices, with the figures", () => {
    expect([...html.matchAll(/class="lab-facts__label"[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(["Playbook", "Voice", "Chat and prices"]);
    expect(text(row("stages"))).toBe("Stages6 · Open to After");
    expect(text(row("answers"))).toBe("Approved answers1");
    expect(text(row("model"))).toBe("Voice modelGemini 3.8 Live");
    expect(text(row("voice"))).toMatch(/^Voice and paceZephyr · normal pace$/);
    expect(text(row("longest"))).toBe("Longest call6 min");
    expect(text(row("chat"))).toBe("Chat repliesBalanced");
    expect(text(row("price_list"))).toBe("Price listIsrael prices · Live");
    expect(text(row("catalog"))).toBe("Catalog3 items");
    // The agent picture: the real picture, 24px, with the logo colour.
    expect(row("picture")).toMatch(/<span class="lab-facts__pic" style="--lcs-logo:#123456"><span class="lcs-pic lcs-pic--photo"[^>]*data-agent-picture="avatar4">/);
    // Never a raw model id.
    expect(html).not.toMatch(/google\/|claude-|effort/);
  });

  it("a value that differs from live: a dot and (live: X) in muted text; the same value: neither", () => {
    expect(row("profile")).toContain('data-differs=""');
    expect(row("profile")).toContain('<span class="lab-facts__dot" aria-hidden="true" data-differs-dot=""></span>');
    expect(text(row("profile"))).toBe("Sales profileEnergetic sellerDiffers from live(live: Consultative advisor)");
    expect(row("profile")).toContain('<span class="lab-facts__live">(live: Consultative advisor)</span>');
    expect(text(row("cards"))).toBe("Objection cards19 · 2 your ownDiffers from live(live: 19 · 0 your own)");
    for (const same of ["stages", "answers", "voice", "fillers", "picture", "chat", "price_list", "catalog"]) {
      expect(row(same), same).not.toContain("data-differs");
    }
    // Against no live version (the live one itself): no dots at all.
    expect(renderToStaticMarkup(<VersionFacts groups={facts(live, null)} initials="" />)).not.toContain("data-differs");
  });
});

describe("test lab side panel: Agent steps (WP6, the shared per-reply trace)", () => {
  const line = (text: string) => ({ text, parts: [{ text }] });
  const at = new Date("2026-12-12T10:00:00Z");
  const thread = [
    { id: "a1", actor: "agent", body: "Hi, how many sites?", createdAt: at },
    { id: "b1", actor: "buyer", body: "Two.", createdAt: at },
    { id: "a2", actor: "agent", body: "Got  it,\ntwo sites.", createdAt: at },
    { id: "a3", actor: "agent", body: "An older reply without a record.", createdAt: at },
  ];
  const lines = { a1: line("Opening: playbook question"), a2: line("Step 2 · Understand · 1 fact"), b1: line("never a buyer line") };

  it("rows: each agent message with a record, in the thread's order; a call's line shows its time in the call", () => {
    const rows = traceItems(thread, lines, () => "12:00");
    expect(rows.map((r) => [r.id, r.when, r.text, r.line.text])).toEqual([
      ["a1", "12:00", "Hi, how many sites?", "Opening: playbook question"],
      ["a2", "12:00", "Got it, two sites.", "Step 2 · Understand · 1 fact"],
    ]);
    const call = traceItems([{ id: "c1", actor: "agent", body: "Hello", createdAt: at, voiceSessionId: "s", spokenAtMs: 75_000 }], { c1: line("Told step 1 · Open") }, () => "12:00");
    expect(call[0].when).toBe("1:15");
    expect(traceSummary(0)).toBe("No steps recorded yet");
    expect(traceSummary(1)).toBe("1 reply");
    expect(traceSummary(3)).toBe("3 replies");
  });

  it("the section: after Deal state only during a conversation, closed by default; the shared trace line per row; the empty text", () => {
    expect(sectionsFor("during", { call: true, deal: true, test: false, trace: true })).toEqual(["version", "call", "deal", "trace", "recent", "versions"]);
    expect(sectionsFor("before", { call: true, deal: true, test: false, trace: true })).toEqual(["version", "recent", "versions"]);
    expect(defaultOpen("during").trace).toBe(false);
    const load = async () => null;
    const rows = traceItems(thread, lines, () => "12:00").map((r) => ({ ...r, loadDetail: load }));
    const html = renderToStaticMarkup(
      <LabPanel phase="during" version={null} call={null} deal={null} recent={{ title: "Recent", summary: "r", body: null }} versions={{ summary: "v", body: null }}
        trace={{ summary: traceSummary(rows.length), body: <LabTraceList rows={rows} /> }} />,
    );
    expect(sections(html)).toEqual(["trace", "recent", "versions"]);
    expect(expanded(html).trace).toBe(false);
    expect(text(html)).toContain("Agent steps2 replies");
    expect(html.split('data-trace-line=""').length - 1).toBe(2);
    expect(html).toContain('<summary class="sas-trace__line" title="Step 2 · Understand · 1 fact"');
    expect(html).toContain('<span class="lab-trace__said" dir="auto" title="Got it, two sites.">Got it, two sites.</span>');
    const empty = renderToStaticMarkup(<LabTraceList rows={[]} />);
    expect(text(empty)).toBe("No steps recorded yet");
    expect(empty).not.toContain("data-trace-line");
  });
});
