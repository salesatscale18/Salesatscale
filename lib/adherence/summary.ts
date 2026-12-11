/**
 * The Quality tab on Conversations (monitoring design §3c, WP4): the adherence checks (lib/adherence) over a bounded
 * window of conversations, counted per check. Computed on read, nothing stored (the check logic is still changing).
 *
 * Cost: one query for the window (the latest QUALITY_WINDOW conversations matching the filter) and its total, then
 * loadAdherenceCases in chunks of QUALITY_CHUNK (nine queries per chunk, not per conversation), then one query for the
 * playbook hashes the window's records name. 200 conversations = 2 + 4 x 9 + 1 = 39 queries. Only the Quality page
 * calls this; no other page waits on it.
 *
 * Counting (owner decision 3a; UX rulings 11 Dec): per summary row and conversation (a row is one check, or for the
 * opening question both opening checks, so a conversation failing either counts once):
 * - problem: a failure known as recorded or agent reported (confirmed), that reached the buyer;
 * - possible: a failure that is only inferred. Counted apart, never added to problems or used for the ranking;
 * - caught: a recorded failure the buyer never saw (the figure guard rewrote, removed or handed over the reply before
 *   it was sent). Not a problem; shown apart, in a closed fold;
 * - can't tell, pass and n/a are counted too (platform staff see them).
 * objection_recorded is a staff-only row (not shown to account users, not in their "had at least one problem").
 * `playbook_changed` is not a problem: it is reported as the day the playbook changed within the window.
 */
import { and, desc, eq, gte, inArray, isNull, ne, notLike, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, conversations, leads, turnRecords, voiceSessions } from "@/db/schema";
import { FLOW_SCENARIO_PREFIX } from "@/lib/flow-test/config";
import { PRACTICE_CHANNEL } from "@/lib/practice/channel";
import { localDateIso, safeTimezone } from "@/lib/format";
import { loadAdherenceCases } from "./load";
import { runAdherence, verdictOf } from "./run";
import type { CheckId, CheckResult, ConversationChecks } from "./types";

/** At most this many conversations are checked per view (the latest matching the filter); the screen says so. */
export const QUALITY_WINDOW = 200;
/** Conversations read per loader call (nine queries each). */
export const QUALITY_CHUNK = 50;
/** Under this many conversations the shares are not shown ("too few to compare yet"). */
export const QUALITY_MIN_SAMPLE = 20;
/** Conversations listed under one row when it is opened (the latest); "Show all" opens the rest in place. */
export const QUALITY_HITS_SHOWN = 10;

export const QUALITY_PERIODS = [7, 30, 90] as const;
export type QualityPeriod = (typeof QUALITY_PERIODS)[number];
export const QUALITY_CHANNELS = ["all", "call", "chat"] as const;
export type QualityChannel = (typeof QUALITY_CHANNELS)[number];
export const QUALITY_KINDS = ["real", "test"] as const;
export type QualityKind = (typeof QUALITY_KINDS)[number];

/** The summary's rows, in their fixed order: each is one check, except "opening" (both opening checks). */
export const QUALITY_ROWS = [
  "opening", "step_order", "objection_recorded", "card_steps", "price_allowed", "figures_sourced", "lookup_before_claim", "handoff_rule", "question_budget",
] as const;
export type QualityRowId = (typeof QUALITY_ROWS)[number];
export const ROW_CHECKS: Record<QualityRowId, readonly CheckId[]> = {
  opening: ["opening_chat", "opening_call"], step_order: ["step_order"], objection_recorded: ["objection_recorded"], card_steps: ["card_steps"],
  price_allowed: ["price_allowed"], figures_sourced: ["figures_sourced"], lookup_before_claim: ["lookup_before_claim"], handoff_rule: ["handoff_rule"],
  question_budget: ["question_budget"],
};
/** Rows only platform staff see (and only staff count). */
export const STAFF_ONLY_ROWS: ReadonlySet<QualityRowId> = new Set(["objection_recorded"]);
/** The rows a viewer sees, in order. */
export const visibleRows = (staff: boolean): QualityRowId[] => QUALITY_ROWS.filter((r) => staff || !STAFF_ONLY_ROWS.has(r));

/**
 * A recorded failure the buyer never saw: the figure guard (reply_figures) rewrote the reply, removed the sentences
 * with the figure, or handed the chat over with the draft, all before anything was sent. Every other info-level
 * failure either reached the buyer (question_budget's asked-twice count) or is staff-only (objection_recorded), or is
 * not a row (playbook_changed); see the WP4 report.
 */
export function caughtBeforeBuyer(r: CheckResult): boolean {
  return r.id === "figures_sourced" && r.status === "fail" && r.basis === "recorded" && typeof r.detail?.guard === "string";
}

export type QualityFilter = {
  /** "live": the account's live version (default); "all"; or one version's id. */
  version: string;
  channel: QualityChannel;
  /** Days back from now (default 30); ignored when `from` is set. */
  days: QualityPeriod;
  /** A start day (YYYY-MM-DD, in the account's zone), from the playbook-change link; null: `days` applies. */
  from: string | null;
  /** Real conversations (default) or the test lab's; never mixed. "Test this agent" chats are left out. */
  kind: QualityKind;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_ISO = /^\d{4}-\d{2}-\d{2}$/;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export const DEFAULT_QUALITY_FILTER: QualityFilter = { version: "live", channel: "all", days: 30, from: null, kind: "real" };

/** The filter from the URL; anything unknown falls back to the default (pure). */
export function parseQualityFilter(sp: Record<string, string | string[] | undefined>): QualityFilter {
  const v = one(sp.version);
  const ch = one(sp.channel);
  const d = Number(one(sp.days));
  const from = one(sp.from);
  const kind = one(sp.kind);
  const validDay = DAY_ISO.test(from) && !Number.isNaN(Date.parse(`${from}T00:00:00Z`)) && new Date(`${from}T00:00:00Z`).toISOString().slice(0, 10) === from;
  return {
    version: v === "all" || UUID.test(v) ? v : "live",
    channel: (QUALITY_CHANNELS as readonly string[]).includes(ch) ? (ch as QualityChannel) : "all",
    days: (QUALITY_PERIODS as readonly number[]).includes(d) ? (d as QualityPeriod) : 30,
    from: validDay ? from : null,
    kind: kind === "test" ? "test" : "real",
  };
}

/** The URL parameters of a filter, defaults left out (pure). */
export function qualityParams(f: QualityFilter): Record<string, string | undefined> {
  return {
    version: f.version === "live" ? undefined : f.version,
    channel: f.channel === "all" ? undefined : f.channel,
    days: f.from || f.days === 30 ? undefined : String(f.days),
    from: f.from ?? undefined,
    kind: f.kind === "real" ? undefined : f.kind,
  };
}

/** The instant a local day starts in `zone` (pure; DST-safe to the hour). */
export function startOfLocalDay(dayIso: string, zone: string | null | undefined): Date {
  const tz = safeTimezone(zone);
  const [y, m, d] = dayIso.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const offsetAt = (at: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - at;
  };
  let at = guess - offsetAt(guess);
  at = guess - offsetAt(at);
  return new Date(at);
}

/** When the window starts (pure). */
export function qualitySince(f: QualityFilter, now: Date, zone: string | null | undefined): Date {
  return f.from ? startOfLocalDay(f.from, zone) : new Date(now.getTime() - f.days * 86_400_000);
}

/** One conversation listed under a check (opened at its moment). */
export type QualityHit = {
  conversationId: string;
  /** The message the result is about (the moment), when there is one. */
  messageId: string | null;
  /** Only inferred ("possible"), not confirmed. */
  possible: boolean;
  leadName: string;
  company: string | null;
  startedAt: Date;
};

export type QualityRow = {
  id: QualityRowId;
  /** Conversations with a confirmed failure that reached the buyer. The ranking uses this only. */
  problems: number;
  /** Conversations with an inferred failure only (never added to `problems`). */
  possible: number;
  /** Conversations where a failure was caught before the buyer saw it (not a problem). */
  caught: number;
  cantTell: number;
  pass: number;
  na: number;
  /** Conversations the row's checks ran on (every counted conversation). */
  conversations: number;
  /** Problems and possible ones, newest first. */
  hits: QualityHit[];
  /** The caught ones, newest first. */
  caughtHits: QualityHit[];
};

export type QualityReport = {
  filter: QualityFilter;
  since: Date;
  /** Conversations matching the filter in the period. */
  total: number;
  /** Conversations checked (at most QUALITY_WINDOW, the latest). */
  counted: number;
  /** Counted conversations with at least one confirmed problem in a row the viewer sees. */
  withProblems: number;
  /** Counted conversations with at least one turn record. */
  recorded: number;
  /** Counted conversations that started before replies were recorded (TRACE_RECORDING_SINCE). */
  beforeRecording: number;
  /** Rows with a problem or a possible one, ranked by problems, then possible ones, then the fixed order. */
  rows: QualityRow[];
  /** Rows with failures caught before the buyer saw them (the closed fold at the bottom). */
  caught: QualityRow[];
  /** Rows that found nothing at all in the window. */
  quiet: QualityRowId[];
  /** The latest day a new playbook appears in the window's records (null: one playbook throughout). */
  playbookChange: { at: Date; conversations: number } | null;
  /** The live version when the filter is "live" (null: the account has none). */
  liveVersionId: string | null;
};

/** Agent replies are recorded from this day (WP1 reached production on 11 Dec 2026). */
export const TRACE_RECORDING_SINCE = new Date("2026-12-11T00:00:00Z");

type WindowRow = { id: string; createdAt: Date; leadName: string; company: string | null };

/** The conversations the filter selects (SQL, scoped by account). */
function windowWhere(accountId: string, f: QualityFilter, since: Date, liveVersionId: string | null): SQL {
  const hasCall = or(eq(conversations.channel, "voice"),
    sql`exists (select 1 from ${voiceSessions} where ${voiceSessions.conversationId} = ${conversations.id} and ${voiceSessions.accountId} = ${accountId})`)!;
  return and(
    eq(conversations.accountId, accountId),
    gte(conversations.createdAt, since),
    // Simulation room sessions are a person selling, not the agent.
    ne(conversations.channel, PRACTICE_CHANNEL),
    f.kind === "test"
      // Test lab chats and calls; "Test this agent" chats have their own report.
      ? and(eq(conversations.isTest, true), or(isNull(conversations.scenario), notLike(conversations.scenario, `${FLOW_SCENARIO_PREFIX}%`)))
      : eq(conversations.isTest, false),
    f.version === "live" ? (liveVersionId ? eq(conversations.agentVersionId, liveVersionId) : sql`false`)
      : f.version === "all" ? undefined : eq(conversations.agentVersionId, f.version),
    f.channel === "call" ? hasCall : f.channel === "chat" ? sql`not (${hasCall})` : undefined,
  )!;
}

const newestFirst = (a: QualityHit, b: QualityHit) => b.startedAt.getTime() - a.startedAt.getTime() || a.conversationId.localeCompare(b.conversationId);

/** The rows counted over a list of checked conversations, for staff or for account users (pure; exported for tests). */
export function countQuality(checked: readonly ConversationChecks[], meta: ReadonlyMap<string, WindowRow>, opts: { staff?: boolean } = {}): Pick<QualityReport, "withProblems" | "recorded" | "beforeRecording" | "rows" | "caught" | "quiet"> {
  const ids = visibleRows(!!opts.staff);
  const rows = new Map<QualityRowId, QualityRow>(ids.map((id) => [id, { id, problems: 0, possible: 0, caught: 0, cantTell: 0, pass: 0, na: 0, conversations: 0, hits: [], caughtHits: [] }]));
  let withProblems = 0;
  let recorded = 0;
  let beforeRecording = 0;
  for (const c of checked) {
    if (c.recorded > 0) recorded++;
    const m = meta.get(c.conversationId);
    if (m && m.createdAt < TRACE_RECORDING_SINCE) beforeRecording++;
    const hit = (messageId: string | null | undefined, possible: boolean): QualityHit => ({
      conversationId: c.conversationId, messageId: messageId ?? null, possible,
      leadName: m?.leadName ?? "", company: m?.company ?? null, startedAt: m?.createdAt ?? new Date(0),
    });
    let problem = false;
    for (const id of ids) {
      const checks = ROW_CHECKS[id];
      const mine = c.results.filter((r) => checks.includes(r.id));
      if (!mine.length) continue;
      const row = rows.get(id)!;
      row.conversations++;
      const caught = mine.filter(caughtBeforeBuyer);
      const rest = mine.filter((r) => !caughtBeforeBuyer(r));
      const confirmed = rest.filter((r) => r.status === "fail" && r.basis !== "inferred");
      const possible = rest.filter((r) => r.status === "fail" && r.basis === "inferred");
      if (confirmed.length) {
        row.problems++;
        problem = true;
        row.hits.push(hit(confirmed.find((r) => r.messageId)?.messageId, false));
      } else if (possible.length) {
        row.possible++;
        row.hits.push(hit(possible.find((r) => r.messageId)?.messageId, true));
      } else if (rest.length) {
        const v = verdictOf(rest);
        if (v.status === "cant_tell") row.cantTell++;
        else if (v.status === "pass") row.pass++;
        else row.na++;
      }
      if (caught.length) {
        row.caught++;
        row.caughtHits.push(hit(caught.find((r) => r.messageId)?.messageId, false));
      }
    }
    if (problem) withProblems++;
  }
  const all = [...rows.values()];
  for (const r of all) {
    r.hits.sort(newestFirst);
    r.caughtHits.sort(newestFirst);
  }
  const order = (id: QualityRowId) => QUALITY_ROWS.indexOf(id);
  return {
    withProblems,
    recorded,
    beforeRecording,
    rows: all.filter((r) => r.problems > 0 || r.possible > 0)
      .sort((a, b) => b.problems - a.problems || b.possible - a.possible || order(a.id) - order(b.id)),
    caught: all.filter((r) => r.caught > 0),
    quiet: all.filter((r) => r.problems === 0 && r.possible === 0 && r.caught === 0).map((r) => r.id),
  };
}

/**
 * The day a new playbook first appears in the window's records, per channel (a call's playbook text includes its voice
 * settings, so chat and call hashes are compared apart), the latest such day across channels. One query.
 */
async function playbookChangeOf(db: Db, accountId: string, ids: readonly string[], checked: readonly ConversationChecks[]): Promise<QualityReport["playbookChange"]> {
  if (!ids.length) return null;
  const firsts = await db.select({ channel: turnRecords.channel, hash: turnRecords.playbookHash, first: sql<unknown>`min(${turnRecords.createdAt})` })
    .from(turnRecords)
    .where(and(eq(turnRecords.accountId, accountId), inArray(turnRecords.conversationId, [...ids])))
    .groupBy(turnRecords.channel, turnRecords.playbookHash);
  let at: Date | null = null;
  for (const ch of new Set(firsts.map((r) => r.channel))) {
    const times = firsts.filter((r) => r.channel === ch).map((r) => (r.first instanceof Date ? r.first : new Date(String(r.first)))).sort((a, b) => a.getTime() - b.getTime());
    if (times.length > 1 && (!at || times[times.length - 1] > at)) at = times[times.length - 1];
  }
  if (!at) return null;
  // How many conversations changed playbook while they ran (the check's own finding).
  const conversations = checked.filter((c) => c.verdicts.playbook_changed?.status === "fail").length;
  return { at, conversations };
}

/**
 * The Quality report for one account (the caller checks access). `now` and `zone` set the period. Never calls a
 * model. Reads at most QUALITY_WINDOW conversations.
 */
export async function qualityReport(db: Db, accountId: string, filter: QualityFilter, opts: { now?: Date; zone?: string | null; window?: number; chunk?: number; staff?: boolean } = {}): Promise<QualityReport> {
  const now = opts.now ?? new Date();
  const window = Math.max(1, Math.min(opts.window ?? QUALITY_WINDOW, QUALITY_WINDOW));
  const chunk = Math.max(1, opts.chunk ?? QUALITY_CHUNK);
  const since = qualitySince(filter, now, opts.zone);
  const [live] = filter.version === "live"
    ? await db.select({ id: agentVersions.id }).from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live")))
    : [];
  const liveVersionId = live?.id ?? null;
  const where = windowWhere(accountId, filter, since, liveVersionId);
  const [[{ total }], rows] = await Promise.all([
    db.select({ total: sql<number>`count(*)`.mapWith(Number) }).from(conversations).where(where),
    db.select({ id: conversations.id, createdAt: conversations.createdAt, leadName: leads.fullName, company: leads.company })
      .from(conversations)
      .innerJoin(leads, and(eq(leads.id, conversations.leadId), eq(leads.accountId, accountId)))
      .where(where)
      .orderBy(desc(conversations.createdAt), desc(conversations.id))
      .limit(window),
  ]);
  const meta = new Map<string, WindowRow>(rows.map((r) => [r.id, r]));
  const ids = rows.map((r) => r.id);
  const checked: ConversationChecks[] = [];
  for (let i = 0; i < ids.length; i += chunk) {
    const part = ids.slice(i, i + chunk);
    const cases = await loadAdherenceCases(db, accountId, part);
    for (const id of part) {
      const c = cases.get(id);
      if (c) checked.push(runAdherence(c));
    }
  }
  const counted = countQuality(checked, meta, { staff: opts.staff });
  return {
    filter, since, total, counted: checked.length, ...counted,
    playbookChange: await playbookChangeOf(db, accountId, ids, checked),
    liveVersionId,
  };
}

/** The local day (YYYY-MM-DD) of a playbook change, for the "from that day" link (pure). */
export const changeDayOf = (at: Date, zone: string | null | undefined) => localDateIso(at, zone);
