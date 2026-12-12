/**
 * The test lab's side panel (owner-approved design, 4 Dec 2026; UX sign-off with 8 changes): what each foldable
 * section shows, as plain data. Pure: no database, no React. The page (page.tsx) loads the rows and lab-panel.tsx
 * draws them; tests/unit/lab-panel.test.tsx checks both.
 *
 * Sections, in order: This version, Test this agent (only when the page passes it), This call, Deal state, Agent steps,
 * Recent test calls / chats, Versions. Before a conversation is shown ("before"), This call, Deal state and Agent steps
 * are not shown at all; once one is ("during"), This call and Deal state open (Agent steps starts closed).
 */
import { PLAY_KEYS, type AgentVersion, type Playbook } from "@/db/schema";
import { t, type MessageKey } from "@/lib/i18n";
import { versionOptionLabel } from "@/lib/agent/version-label";
import { leadSteps, stepTitle, type StepsSource } from "@/lib/leads/stage";
import { callClock, callLimitShort, defaultVoiceOf, elevenChosen } from "@/lib/voice/lab";
import { salesProfileLabel } from "@/lib/voice/sales-profile";
import { resolveVoiceSettings, voiceCapabilities, voiceModelLabel, type VoiceSettings } from "@/lib/voice/settings";
import type { AgentPicture } from "@/lib/voice/agent-picture";
import { DEFAULT_ELEVEN_MODEL, DEFAULT_ELEVEN_VOICE, elevenChoiceText } from "@/lib/voice-rt-eleven/catalog";

export const LAB_SECTIONS = ["version", "test", "call", "deal", "trace", "recent", "versions"] as const;
export type LabSectionId = (typeof LAB_SECTIONS)[number];
/** "before": no conversation on screen (before a call); "during": a conversation or call is shown (during or after). */
export type LabPhase = "before" | "during";
export type OpenState = Record<LabSectionId, boolean>;

/**
 * The sections shown in a phase, in order. Before a call, This call and Deal state are hidden (UX sign-off, item 1).
 * Test this agent (lib/flow-test) shows, right after This version, only when `has.test` (FLOW_TEST_ENABLED). Agent
 * steps (the open test chat or call's per-reply trace, WP6) shows after Deal state while a conversation is on screen.
 */
export function sectionsFor(phase: LabPhase, has: { call: boolean; deal: boolean; test: boolean; trace?: boolean }): LabSectionId[] {
  return LAB_SECTIONS.filter((s) => (s === "call" ? phase === "during" && has.call : s === "deal" ? phase === "during" && has.deal : s === "trace" ? phase === "during" && !!has.trace : s === "test" ? has.test : true));
}

/**
 * The default open sections. Before a call: This version and Recent. A conversation or call shown: This call and Deal
 * state. Versions, Test this agent and Agent steps are always closed. At phone width every section starts closed.
 */
export function defaultOpen(phase: LabPhase, phone = false): OpenState {
  if (phone) return { version: false, test: false, call: false, deal: false, trace: false, recent: false, versions: false };
  return phase === "before"
    ? { version: true, test: false, call: false, deal: false, trace: false, recent: true, versions: false }
    : { version: false, test: false, call: true, deal: true, trace: false, recent: false, versions: false };
}

/** The version fields the panel reads (an agent_versions row). */
export type PanelVersion = { id: string; version: number; status: AgentVersion["status"]; playbook: Playbook; effort: string; voiceSettings: VoiceSettings | null };

/** One row of This version: its label, its value and, when it differs from the live version, the live value. */
export type FactRow = { key: string; label: string; value: string; live: string | null; picture?: AgentPicture };
export type FactGroup = { key: "playbook" | "voice" | "chat"; label: string; rows: FactRow[] };

/** Price lists as they stand (account-wide, not part of a version): one entry per list. */
export type PriceListFact = { name: string; live: boolean; draft: boolean };

export type VersionFactsInput = {
  version: PanelVersion;
  /** The live version to compare with; null when `version` is live or there is none. */
  live: PanelVersion | null;
  /** The model each side's calls use (lib/voice/settings.ts versionModelId). */
  modelId: (v: PanelVersion) => string;
  /** The longest call of each side, in seconds (lib/voice/settings.ts maxCallSeconds). */
  maxSec: (v: PanelVersion) => number;
  /** Show the Voice group (whoever may make test calls). */
  voice: boolean;
  priceLists: PriceListFact[];
  /** Active items in the published catalog; null when none is published. */
  catalogItems: number | null;
};

const EFFORT_KEY: Record<string, MessageKey> = { low: "lab.panel.chat.low", medium: "lab.panel.chat.medium", high: "lab.panel.chat.high" };
/** "Balanced": how the chat agent replies, as a plain word. Never a model id (sellers do not see models). */
export function chatRepliesLabel(effort: string): string {
  return t(EFFORT_KEY[effort] ?? "lab.panel.chat.other");
}

const titleCase = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** The voice a version's calls speak with: "Zephyr", the ElevenLabs choice, or the model's default. */
export function voiceName(v: PanelVersion, modelId: string): string {
  const s = resolveVoiceSettings(v.voiceSettings, modelId);
  if (elevenChosen(s, modelId)) return elevenChoiceText({ model: s.elevenModel ?? DEFAULT_ELEVEN_MODEL, voice: s.elevenVoice ?? DEFAULT_ELEVEN_VOICE }, { short: true });
  const caps = voiceCapabilities(modelId);
  const name = s.voice ?? defaultVoiceOf(caps);
  return name && caps.voices.length ? titleCase(name) : t("lab.panel.voice_default");
}

function priceListText(lists: readonly PriceListFact[]): string {
  if (!lists.length) return t("lab.panel.price.none");
  if (lists.length > 1) return t("lab.panel.price.many", { n: lists.length, live: lists.filter((l) => l.live).length });
  const [l] = lists;
  return t(l.live ? (l.draft ? "lab.panel.price.live_draft" : "lab.panel.price.live") : "lab.panel.price.draft", { name: l.name });
}

function catalogText(n: number | null): string {
  if (n === null) return t("lab.panel.catalog.none");
  return n === 1 ? t("lab.panel.catalog.one") : t("lab.panel.catalog.items", { n });
}

/** The objection cards (one per selling situation) and how many are the seller's own. */
export function ownCards(p: Playbook): number {
  return PLAY_KEYS.filter((k) => !!p.plays?.[k]?.own).length;
}

/**
 * This version's body: Playbook, Voice (only for `voice`), Chat and prices. Each row that differs from the live
 * version carries the live value (`live`); price lists and the catalog are shared by every version, so never differ.
 */
export function versionFacts(i: VersionFactsInput): FactGroup[] {
  const sides = (f: (v: PanelVersion) => string, key: string, label: string, extra?: Partial<FactRow>): FactRow => {
    const value = f(i.version);
    const live = i.live ? f(i.live) : null;
    return { key, label, value, live: live !== null && live !== value ? live : null, ...extra };
  };
  // The version's own steps (its flow's steps that are on, with the company's names): "6 · Open to After" for the default.
  const stages = (v: PanelVersion) => {
    const steps = leadSteps(v.playbook as StepsSource);
    return t("lab.panel.row.stages_value", { n: steps.length, first: stepTitle(steps[0]!), last: stepTitle(steps[steps.length - 1]!) });
  };
  const groups: FactGroup[] = [{
    key: "playbook", label: t("lab.panel.version.playbook"), rows: [
      sides(stages, "stages", t("lab.panel.row.stages")),
      sides((v) => t("lab.panel.row.objection_cards_value", { n: PLAY_KEYS.length, own: ownCards(v.playbook) }), "cards", t("lab.panel.row.objection_cards")),
      sides((v) => String(v.playbook.objections.length), "answers", t("lab.panel.row.answers")),
    ],
  }];
  if (i.voice) {
    const settings = (v: PanelVersion) => resolveVoiceSettings(v.voiceSettings, i.modelId(v));
    const rows: FactRow[] = [];
    // A model with no label of its own is not named (never a raw id).
    const label = (v: PanelVersion) => { const id = i.modelId(v); const l = voiceModelLabel(id); return l && l !== id ? l : ""; };
    if (label(i.version)) rows.push(sides(label, "model", t("lab.panel.row.voice_model")));
    rows.push(
      sides((v) => `${voiceName(v, i.modelId(v))} · ${t(`lab.panel.pace.${settings(v).pace}` as MessageKey)}`, "voice", t("lab.panel.row.voice")),
      sides((v) => salesProfileLabel(settings(v).salesProfile) ?? t("lab.panel.row.profile_none"), "profile", t("lab.panel.row.profile")),
      sides((v) => t(settings(v).fillers ? "lab.panel.row.fillers_on" : "lab.panel.row.fillers_off"), "fillers", t("lab.panel.row.fillers")),
      sides((v) => callLimitShort(i.maxSec(v)), "longest", t("lab.panel.row.longest")),
      sides((v) => t(`voice.settings.picture.${settings(v).agentPicture ?? "sparkle"}` as MessageKey), "picture", t("lab.panel.row.picture"), { picture: settings(i.version).agentPicture ?? "sparkle" }),
    );
    groups.push({ key: "voice", label: t("lab.panel.version.voice"), rows });
  }
  groups.push({
    key: "chat", label: t("lab.panel.version.chat"), rows: [
      sides((v) => chatRepliesLabel(v.effort), "chat", t("lab.panel.row.chat")),
      { key: "price_list", label: t("lab.panel.row.price_list"), value: priceListText(i.priceLists), live: null },
      { key: "catalog", label: t("lab.panel.row.catalog"), value: catalogText(i.catalogItems), live: null },
    ],
  });
  return groups;
}

/**
 * The version pill, with the shared label (lib/agent/version-label.ts versionOptionLabel): "v7 · Draft",
 * "v6 · Value-first pricing · 4 Dec · Live", "v5 · 2 Dec". `date` formats a day (formatDayMonthIn(d, tz)).
 */
export function versionPill(v: Pick<AgentVersion, "version" | "status" | "changeNote" | "updatedAt">, date: (d: Date) => string): string {
  return versionOptionLabel(v, date);
}

/** "1 change from live", "3 changes from live". */
export function changesText(n: number): string {
  return n === 1 ? t("compare.changes_from_live_one") : t("compare.changes_from_live", { n });
}

/**
 * This version's closed line: "Zephyr · Energetic seller · Avatar 4" (no voice model: it is in the body), then "N
 * changes from live" when it is a draft that differs (`changes`). Without voice: chat replies and the price list.
 */
export function versionSummary(groups: readonly FactGroup[], changes: number | null): { parts: string[]; changes: string | null } {
  const row = (k: string) => groups.flatMap((g) => g.rows).find((r) => r.key === k);
  const voice = groups.some((g) => g.key === "voice");
  const parts = voice
    ? [row("voice")?.value.split(" · ")[0], row("profile")?.value === t("lab.panel.row.profile_none") ? null : row("profile")?.value, row("picture")?.value]
    : [row("chat") ? `${t("lab.panel.row.chat")}: ${row("chat")!.value}` : null, row("price_list")?.value];
  return { parts: parts.filter((p): p is string => !!p), changes: changes ? changesText(changes) : null };
}

/** This call's closed line: "Ended · 1:15 · ₪0.14", "In progress", or "No call yet". */
export function callSummary(c: { status: "ended" | "on" | null; durationSec?: number | null; cost?: string | null }): string {
  if (c.status === null) return t("lab.panel.call.none");
  if (c.status === "on") return t("lab.panel.call.on");
  return [t("lab.panel.call.ended"), callClock(c.durationSec ?? 0), c.cost].filter(Boolean).join(" · ");
}

/** Deal state's closed line: "2 of 8 known · next: Create the quote". */
export function dealSummary(known: number, total: number, nextStep: string | null | undefined): string {
  const parts = [t("lab.panel.deal.known", { n: known, total })];
  if (nextStep?.trim()) parts.push(t("lab.panel.deal.next", { step: nextStep.trim() }));
  return parts.join(" · ");
}

/** The last test chat or call's length: the call's "1:15", or the chat's message count. */
export function recentLength(x: { durationSec?: number | null; messages?: number | null }): string | null {
  if (typeof x.durationSec === "number") return callClock(x.durationSec);
  if (typeof x.messages === "number") return x.messages === 1 ? t("lab.panel.recent.messages_one") : t("lab.panel.recent.messages", { n: x.messages });
  return null;
}

/** One agent reply (or spoken agent line of a call) of the open conversation with its trace line (lib/trace/view.ts). */
export type TraceItem<L> = { id: string; when: string; text: string; line: L };

/** The thread's messages the Agent steps section reads (the page's conversation view). */
export type TraceThreadMessage = { id: string; actor: string; body: string; createdAt: Date; voiceSessionId?: string | null; spokenAtMs?: number | null };

/**
 * Agent steps' rows: each agent message of the thread that has a trace record (`lines`, lib/trace/show.ts
 * turnLinesFor), in the thread's order, with when it was said (a call's line: its time in the call, "0:12"; a chat
 * reply: `time(createdAt)`) and its text. Messages without a record (older replies, buyer lines) are left out.
 */
export function traceItems<L>(thread: readonly TraceThreadMessage[], lines: Record<string, L>, time: (at: Date) => string): TraceItem<L>[] {
  return thread.flatMap((m) => {
    const line = m.actor === "agent" ? lines[m.id] : undefined;
    if (!line) return [];
    const when = m.voiceSessionId && typeof m.spokenAtMs === "number" ? callClock(m.spokenAtMs / 1000) : time(m.createdAt);
    return [{ id: m.id, when, text: m.body.replace(/\s+/g, " ").trim(), line }];
  });
}

/** Agent steps' closed line: "3 replies", "1 reply", or the empty text. */
export function traceSummary(n: number): string {
  if (n === 0) return t("lab.panel.trace.none");
  return n === 1 ? t("lab.panel.trace.replies_one") : t("lab.panel.trace.replies", { n });
}

/** Recent's closed line: "Last: 12 min ago · v5 · 1:15", or the empty text. */
export function recentSummary(last: { when: string; version: number | null; length: string | null } | null, empty: string): string {
  if (!last) return empty;
  return [t("lab.panel.recent.last", { when: last.when }), last.version === null ? null : t("lab.version", { version: last.version }), last.length].filter(Boolean).join(" · ");
}

/** Versions' closed line: "v5 draft · v4 live · 3 retired". */
export function versionsSummary(versions: readonly Pick<PanelVersion, "version" | "status">[]): string {
  if (!versions.length) return t("lab.panel.versions.none");
  const draft = versions.find((v) => v.status === "draft");
  const live = versions.find((v) => v.status === "live");
  const retired = versions.filter((v) => v.status === "retired").length;
  return [
    draft ? t("lab.panel.versions.draft", { version: draft.version }) : null,
    live ? t("lab.panel.versions.live", { version: live.version }) : null,
    retired ? t("lab.panel.versions.retired", { n: retired }) : null,
  ].filter(Boolean).join(" · ");
}

/** The localStorage key of a phase's remembered open/close choices (UX sign-off item 7: per phase). */
export const foldStoreKey = (phase: LabPhase) => `sas.lab.panel.${phase}`;

/**
 * The open state with the viewer's remembered choices for this phase applied (anything unreadable is ignored). A key
 * missing from the stored object (e.g. "test", stored before that section existed) keeps its default.
 */
export function applyStored(base: OpenState, raw: string | null): OpenState {
  if (!raw) return base;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return base;
    const out = { ...base };
    for (const s of LAB_SECTIONS) {
      const x = (v as Record<string, unknown>)[s];
      if (typeof x === "boolean") out[s] = x;
    }
    return out;
  } catch {
    return base;
  }
}
