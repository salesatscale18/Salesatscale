/**
 * What a seller and platform staff see of one agent reply's trace (monitoring design §3a, WP2). PURE: no db, no
 * clock; the strings come from `t` and everything the record does not hold (fact texts, the version's current
 * playbook hash, whether what the agent read is still kept, the cost) is passed in by the server loader
 * (lib/trace/show.ts).
 *
 * - `turnLine`: the one quiet line under a reply ("Step 2 · Understand · 1 fact · price corrected").
 * - `turnDetail`: the sections shown when the line is opened. Account users get the plain view; `platform: true`
 *   adds the technical layer. The view-model is what is sent to the browser, so platform-only fields are simply
 *   not built for account users (never built and then hidden).
 *
 * Anything not "recorded" (what the agent reported, what is inferred) carries its basis label. Account users never
 * see internal ids, hashes, field names or raw tool names.
 */
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { PLAY_KEYS, type PlayKey } from "@/db/schema";
import type { MessageKey } from "@/lib/i18n";
import type { Basis, TurnGuard, TurnHeavy, TurnRecord } from "./types";

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** One part of the collapsed line; `basis` when it is not recorded (shown with it). */
export type TurnLinePart = { text: string; basis?: string };
export type TurnLineView = { text: string; parts: TurnLinePart[] };

/** One row of a detail section. `href`: a link inside the app; `note`: a smaller second line; `code`: monospace (platform). */
export type DetailRow = { label: string; value: string; basis?: string; href?: string; note?: string; noteHref?: string; tone?: "warn" | "muted"; code?: boolean };
export type DetailSection = { key: "governed" | "step" | "parts" | "objection" | "sources" | "guards" | "technical" | "read"; title: string; rows: DetailRow[] };

/** Whether what the agent read is still kept: held, removed by the keep period, deleted by a person, or never kept. */
export type HeavyState = "held" | "expired" | "deleted" | "not_recorded";

export type TurnDetailView = {
  sections: DetailSection[];
  /** Platform staff only: the instructions text can be loaded (by its hash, on demand). Absent for account users. */
  instructions?: boolean;
  /** Platform staff only: what the agent read, while kept. Absent for account users. */
  read?: { state: HeavyState; note: string; context?: string; results?: { name: string; view: string }[] };
};

/** A fact a lookup returned, as Knowledge has it now (null: removed since). */
export type FactNow = { statement: string; sourceTitle?: string | null } | null;

export type TurnDetailContext = {
  platform: boolean;
  /** The facts named by the record's lookups, by id (a missing or null entry: the fact was removed). */
  facts?: Record<string, FactNow>;
  /** The governing version's playbook changed after this reply (its current hash differs); null: unknown. */
  playbookEditedSince?: boolean | null;
  /** Links into the app (Knowledge and the source page). */
  links?: { fact(id: string): string; source(id: string): string };
  /** Platform: the estimated cost of the reply's model calls in USD micros (null: no price for the model). */
  costMicros?: number | null;
  /** Platform: what the agent read, when still kept. */
  heavy?: TurnHeavy | null;
  heavyState?: HeavyState;
  /** The keep period stamped on the row (days; 0 until deleted; null after a person deleted it). */
  keptDays?: number | null;
  /** Platform: the raw names of the reply's tool calls, in order. */
  rawTools?: string[];
};

const key = (k: string) => k as MessageKey;
const isPlay = (k: string): k is PlayKey => (PLAY_KEYS as readonly string[]).includes(k);

/** A play's name as the playbook editor shows it; a quoted title loses its quotes ("Too expensive"). */
export function playName(play: string | null | undefined, t: Translate): string {
  if (!play || !isPlay(play)) return t("trace.objection.unknown_play");
  const title = DEFAULT_PLAYS[play].title;
  const m = /^"([^"]+)"$/.exec(title);
  return m ? m[1] : title;
}

/** "Understand" from a step label "2 Understand" (the number is shown on its own). */
const stepTitle = (label: string) => label.replace(/^\d+\s+/, "").trim() || label;

/** The basis label for anything not recorded; undefined for recorded. */
export function basisLabel(b: Basis, t: Translate): string | undefined {
  return b === "recorded" ? undefined : t(key(`trace.basis.${b}`));
}

const n = (v: number) => v.toLocaleString("en-US");

/** A guard's short words for the line ("price corrected"). */
function guardShort(g: TurnGuard, t: Translate): string {
  return t(key(`trace.guard.short.${g.kind}`));
}

/** The collapsed line: step, objection (agent reported), facts, guards, opening; empty parts left out. */
export function turnLine(record: TurnRecord, t: Translate): TurnLineView {
  const parts: TurnLinePart[] = [];
  if (record.kind === "failed") parts.push({ text: t("trace.line.failed") });
  if (record.step) {
    parts.push({ text: t(record.channel === "call" ? "trace.line.step_told" : "trace.line.step", { n: record.step.number, label: stepTitle(record.step.label) }) });
  }
  if (record.objection) {
    const name = playName(record.objection.play, t);
    parts.push({
      text: record.objection.step !== null ? t("trace.line.objection_step", { play: name, step: record.objection.step }) : t("trace.line.objection", { play: name }),
      basis: basisLabel("agent_reported", t),
    });
  }
  if (record.knowledge.length) {
    const facts = record.knowledge.reduce((s, k) => s + k.facts.length, 0);
    parts.push({ text: facts === 0 ? t("trace.line.no_facts") : facts === 1 ? t("trace.line.fact") : t("trace.line.facts", { n: facts }) });
  }
  if (record.guards.length) {
    const words: string[] = [];
    for (const g of record.guards) {
      const w = guardShort(g, t);
      if (!words.includes(w)) words.push(w);
    }
    parts.push({ text: words.join(", ") });
  }
  const opening = record.parts.opening;
  if (opening && opening.source !== "none") parts.push({ text: t("trace.line.opening", { source: t(key(`trace.opening.${opening.source}`)) }) });
  return { text: parts.map((p) => (p.basis ? `${p.text} (${p.basis})` : p.text)).join(" · "), parts };
}

const yesNo = (v: boolean, t: Translate) => t(v ? "trace.yes" : "trace.no");
const list = (xs: readonly (string | number)[], t: Translate) => (xs.length ? xs.join(", ") : t("trace.none"));

function versionStatusWord(status: string | null, t: Translate): string {
  return status ? t(key(`trace.version.status.${status}`)) : "";
}

/** A guard in plain words. Platform staff also get the raw tool name and the guard's code. */
function guardRow(g: TurnGuard, t: Translate, platform: boolean, toolLabel: (name: string) => string): DetailRow {
  const tool = g.tool ? toolLabel(g.tool) : t("conv.tool.other");
  let value: string;
  switch (g.kind) {
    case "tool_refused": value = t("trace.guard.tool_refused", { tool }); break;
    case "tool_failed": value = t("trace.guard.tool_failed", { tool }); break;
    case "fixed_reply": value = t(key(`trace.guard.fixed_reply.${g.code && ["opt_out", "card_number", "handoff"].includes(g.code) ? g.code : "other"}`)); break;
    default: value = t(key(`trace.guard.${g.kind}`));
  }
  const notes: string[] = [];
  if (g.rule && (g.kind === "tool_refused" || g.kind === "tool_failed")) notes.push(t("trace.guard.rule", { rule: g.rule }));
  if (g.detail && g.kind.startsWith("figures_")) notes.push(t("trace.guard.figures", { figures: g.detail }));
  if (platform) {
    const tech = [g.kind, g.tool, g.code, g.kind === "voice" ? g.detail : undefined].filter(Boolean).join(" · ");
    if (tech) notes.push(tech);
  }
  return { label: t("trace.guard.label"), value, ...(notes.length ? { note: notes.join(" · ") } : {}) };
}

const shortHash = (h: string | null | undefined) => (h ? h.slice(0, 12) : "—");

/** What the agent read: the note for each state. */
export function heavyNote(state: HeavyState, keptDays: number | null | undefined, t: Translate): string {
  if (state === "held") return keptDays === 0 ? t("trace.read.kept_until_deleted") : t("trace.read.kept_for", { days: keptDays ?? 90 });
  if (state === "expired") return t("trace.read.expired", { days: keptDays ?? 90 });
  if (state === "deleted") return t("trace.read.deleted");
  return t("trace.read.not_recorded");
}

/** The state of `heavy` from the row (pure): held; else deleted (period cleared or "until deleted"), expired, or never kept. */
export function heavyStateOf(row: { heavyHeld: boolean; heavyKeepDays: number | null }, record: Pick<TurnRecord, "governed">): HeavyState {
  if (row.heavyHeld) return "held";
  if (record.governed.contextHash === null) return "not_recorded";
  if (row.heavyKeepDays === null || row.heavyKeepDays === 0) return "deleted";
  return "expired";
}

const viewText = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** USD micros as a small amount ("$0.0123"): a single reply costs fractions of a cent. */
export const usdMicrosText = (micros: number) => `$${(micros / 1_000_000).toFixed(4)}`;

/**
 * The opened view of one reply. `toolLabel`: a tool's plain label (the thread's chips use the same one). Platform
 * fields (the technical section, the instructions, what the agent read) are only built when `ctx.platform`.
 */
export function turnDetail(record: TurnRecord, ctx: TurnDetailContext, t: Translate, toolLabel: (name: string) => string = () => t("conv.tool.other")): TurnDetailView {
  const sections: DetailSection[] = [];
  const reported = basisLabel("agent_reported", t);

  // Governed by
  const g = record.governed;
  const governed: DetailRow[] = [];
  governed.push(g.versionNumber !== null
    ? { label: t("trace.governed.version"), value: [t("trace.governed.version_n", { n: g.versionNumber }), versionStatusWord(g.versionStatus, t)].filter(Boolean).join(" · ") }
    : { label: t("trace.governed.version"), value: t("trace.not_recorded"), tone: "muted" });
  if (ctx.playbookEditedSince) governed.push({ label: t("trace.governed.playbook"), value: t("trace.governed.edited_since"), tone: "warn" });
  else if (ctx.playbookEditedSince === false) governed.push({ label: t("trace.governed.playbook"), value: t("trace.governed.unchanged"), tone: "muted" });
  if (record.kind === "fixed") governed.push({ label: t("trace.governed.reply"), value: t("trace.governed.fixed") });
  if (record.kind === "opener") governed.push({ label: t("trace.governed.reply"), value: t("trace.governed.opener") });
  if (record.kind === "failed") governed.push({ label: t("trace.governed.reply"), value: t("trace.governed.failed"), tone: "warn" });
  sections.push({ key: "governed", title: t("trace.section.governed"), rows: governed });

  // Step
  if (record.step) {
    const s = record.step;
    const rows: DetailRow[] = [
      { label: t(record.channel === "call" ? "trace.step.told" : "trace.step.step"), value: t("trace.step.value", { n: s.number, label: stepTitle(s.label) }) },
    ];
    if (s.variant) rows.push({ label: t("trace.step.variant"), value: t(key(`trace.step.variant.${s.variant}`)) });
    rows.push({ label: t("trace.step.missing"), value: list(s.missingForQuote, t) });
    rows.push({ label: t("trace.step.prices"), value: yesNo(s.pricesAllowed, t) });
    if (s.paused) rows.push({ label: t("trace.step.paused"), value: t("trace.step.paused_value") });
    sections.push({ key: "step", title: t("trace.section.step"), rows });
  }

  // Playbook parts
  const parts: DetailRow[] = [];
  const op = record.parts.opening;
  if (op && op.source !== "none") {
    parts.push({ label: t("trace.parts.opening"), value: t(key(`trace.opening.${op.source}`)), ...(op.expected ? { note: t("trace.parts.expected", { question: op.expected }) } : {}) });
  }
  for (const c of record.parts.cards) {
    parts.push({
      label: t("trace.parts.card"), value: t(c.own ? "trace.parts.card_own" : "trace.parts.card_default", { play: playName(c.play, t) }),
      note: [
        t("trace.parts.steps_offered", { steps: list(c.stepsOffered, t) }),
        t("trace.parts.steps_taken", { steps: list(c.stepsTaken, t) }),
        c.approvedAnswers ? t("trace.parts.card_answers", { n: c.approvedAnswers }) : null,
        c.playFacts ? t("trace.parts.card_facts", { n: c.playFacts }) : null,
      ].filter(Boolean).join(" · "),
    });
  }
  if (g.stableHash) {
    parts.push({ label: t("trace.parts.in_instructions"), value: t("trace.parts.in_instructions_value", { answers: record.parts.approvedAnswersInStable, facts: record.parts.playFactsInStable }) });
  }
  if (parts.length) sections.push({ key: "parts", title: t("trace.section.parts"), rows: parts });

  // Objection: what the agent saved (agent reported) and what was open when the reply started (recorded).
  const obj: DetailRow[] = [];
  if (record.objection) {
    const o = record.objection;
    obj.push({ label: t("trace.objection.play"), value: playName(o.play, t), basis: reported });
    if (o.step !== null) obj.push({ label: t("trace.objection.step"), value: String(o.step), basis: reported });
    obj.push({ label: t("trace.objection.attempt"), value: yesNo(o.attempt, t), basis: reported });
    obj.push({ label: t("trace.objection.status"), value: t(key(`trace.objection.status.${["open", "settled", "dropped"].includes(o.status) ? o.status : "other"}`)), basis: reported });
    if (o.stepsUsed.length || o.attempts) obj.push({ label: t("trace.objection.so_far"), value: t("trace.objection.so_far_value", { steps: list(o.stepsUsed, t), n: o.attempts }), basis: reported });
    if (o.repeatSave) obj.push({ label: t("trace.objection.repeat"), value: t("trace.objection.repeat_value"), tone: "muted" });
  }
  const open = record.parts.openObjection;
  if (open) obj.push({ label: t("trace.objection.open_at_start"), value: playName(open.play, t), note: t("trace.objection.open_note", { steps: list(open.stepsTaken, t), n: open.attempts }) });
  if (obj.length) sections.push({ key: "objection", title: t("trace.section.objection"), rows: obj });

  // Sources: each lookup, its facts as Knowledge has them now.
  if (record.knowledge.length) {
    const rows: DetailRow[] = [];
    for (const k of record.knowledge) {
      rows.push({ label: t("trace.sources.looked_up"), value: t("trace.sources.query", { query: k.query }) });
      if (!k.facts.length) rows.push({ label: t("trace.sources.fact"), value: t("trace.sources.nothing"), tone: "muted" });
      for (const f of k.facts) {
        const now = ctx.facts?.[f.id] ?? null;
        const where = [f.label ?? now?.sourceTitle ?? null, f.locator].filter(Boolean).join(", ");
        rows.push(now
          ? {
            label: t("trace.sources.fact"), value: now.statement, ...(ctx.links ? { href: ctx.links.fact(f.id) } : {}),
            ...(where ? { note: where } : {}), ...(where && f.sourceId && ctx.links ? { noteHref: ctx.links.source(f.sourceId) } : {}),
          }
          : { label: t("trace.sources.fact"), value: t("trace.sources.removed"), tone: "muted", ...(where ? { note: where } : {}) });
      }
    }
    sections.push({ key: "sources", title: t("trace.section.sources"), rows });
  }

  // Guards
  if (record.guards.length) sections.push({ key: "guards", title: t("trace.section.guards"), rows: record.guards.map((x) => guardRow(x, t, ctx.platform, toolLabel)) });

  if (!ctx.platform) return { sections };

  // Platform staff: the technical layer.
  const m = record.model;
  const tech: DetailRow[] = [
    { label: t("trace.tech.model"), value: m.id, code: true },
    ...(m.effort ? [{ label: t("trace.tech.effort"), value: m.effort, code: true }] : []),
    { label: t("trace.tech.rounds"), value: String(m.rounds) },
    m.tokens
      ? { label: t("trace.tech.tokens"), value: t("trace.tech.tokens_value", { in: n(m.tokens.in), out: n(m.tokens.out), read: n(m.tokens.cacheRead), write: n(m.tokens.cacheWrite) }) }
      : { label: t("trace.tech.tokens"), value: t("trace.not_recorded"), tone: "muted" },
    { label: t("trace.tech.cost"), value: ctx.costMicros === null || ctx.costMicros === undefined ? t("trace.tech.no_price") : usdMicrosText(ctx.costMicros), ...(ctx.costMicros !== null && ctx.costMicros !== undefined ? { basis: basisLabel("inferred", t) } : {}) },
    record.ms
      ? { label: t("trace.tech.timings"), value: t("trace.tech.timings_value", { total: n(record.ms.total), model: n(record.ms.model), tools: n(record.ms.tools) }) }
      : { label: t("trace.tech.timings"), value: t("trace.not_recorded"), tone: "muted" },
    { label: t("trace.tech.prompt"), value: `${g.promptCode} · ${record.kind} · ${record.channel}`, code: true },
    { label: t("trace.tech.build"), value: g.build, code: true },
    { label: t("trace.tech.hashes"), value: `playbook ${shortHash(g.playbookHash)} · stable ${shortHash(g.stableHash)} · context ${shortHash(g.contextHash)} · tools ${shortHash(g.toolsHash)}`, code: true },
    ...(record.step ? [{ label: t("trace.tech.step_id"), value: [record.step.id, record.step.kind, record.step.variant].filter(Boolean).join(" · "), code: true }] : []),
    ...(ctx.rawTools?.length ? [{ label: t("trace.tech.raw_tools"), value: ctx.rawTools.join(", "), code: true }] : []),
    ...(record.error ? [{ label: t("trace.tech.error"), value: record.error, code: true, tone: "warn" as const }] : []),
  ];
  sections.push({ key: "technical", title: t("trace.section.technical"), rows: tech });

  const state = ctx.heavyState ?? (ctx.heavy ? "held" : "not_recorded");
  const read: TurnDetailView["read"] = { state, note: heavyNote(state, ctx.keptDays, t) };
  if (state === "held" && ctx.heavy) {
    read.context = ctx.heavy.context;
    read.results = ctx.heavy.results.map((r) => ({ name: r.name, view: viewText(r.view) }));
  }
  return { sections, instructions: !!g.stableHash, read };
}
