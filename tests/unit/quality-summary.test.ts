/**
 * The Quality tab's pure parts (lib/adherence/summary.ts, WP4): the URL filter and its defaults, the start of a local
 * day, and the counting: one verdict per conversation and check, inferred failures counted apart ("possible") and
 * never ranked, playbook_changed never a row, a conversation with a problem counted once.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUALITY_FILTER, QUALITY_ROWS, STAFF_ONLY_ROWS, TRACE_RECORDING_SINCE, caughtBeforeBuyer, countQuality, parseQualityFilter, qualityParams,
  qualitySince, startOfLocalDay, visibleRows,
} from "@/lib/adherence/summary";
import type { CheckResult, ConversationChecks } from "@/lib/adherence/types";
import { CHECK_IDS } from "@/lib/adherence/types";
import { verdictOf } from "@/lib/adherence/run";

const V = "11111111-2222-4333-8444-555555555555";

describe("parseQualityFilter", () => {
  it("defaults: live version, chats and calls, 30 days, real conversations", () => {
    expect(parseQualityFilter({})).toEqual(DEFAULT_QUALITY_FILTER);
    expect(DEFAULT_QUALITY_FILTER).toEqual({ version: "live", channel: "all", days: 30, from: null, kind: "real" });
    expect(qualityParams(DEFAULT_QUALITY_FILTER)).toEqual({ version: undefined, channel: undefined, days: undefined, from: undefined, kind: undefined });
  });

  it("reads known values, falls back on anything else", () => {
    expect(parseQualityFilter({ version: V, channel: "call", days: "90", kind: "test", from: "2026-12-03" }))
      .toEqual({ version: V, channel: "call", days: 90, from: "2026-12-03", kind: "test" });
    expect(parseQualityFilter({ version: "all" }).version).toBe("all");
    expect(parseQualityFilter({ version: "x'; drop", channel: "sms", days: "45", kind: "both", from: "2026-02-30" }))
      .toEqual(DEFAULT_QUALITY_FILTER);
    expect(parseQualityFilter({ from: "3 Dec" }).from).toBeNull();
    expect(parseQualityFilter({ days: ["7", "90"] }).days).toBe(7);
  });

  it("round-trips through the URL parameters; a start day replaces the period", () => {
    const f = { version: "all", channel: "chat" as const, days: 7 as const, from: null, kind: "test" as const };
    const p = Object.fromEntries(Object.entries(qualityParams(f)).filter(([, v]) => v)) as Record<string, string>;
    expect(parseQualityFilter(p)).toEqual(f);
    expect(qualityParams({ ...f, from: "2026-12-03" }).days).toBeUndefined();
  });
});

describe("the period", () => {
  it("a start day begins at local midnight of the account's zone", () => {
    expect(startOfLocalDay("2026-12-03", "Asia/Jerusalem").toISOString()).toBe("2026-12-02T22:00:00.000Z");
    expect(startOfLocalDay("2026-07-03", "Asia/Jerusalem").toISOString()).toBe("2026-07-02T21:00:00.000Z");
    expect(startOfLocalDay("2026-12-03", "UTC").toISOString()).toBe("2026-12-03T00:00:00.000Z");
    expect(startOfLocalDay("2026-12-03", "America/New_York").toISOString()).toBe("2026-12-03T05:00:00.000Z");
  });

  it("days back from now, or the start day", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    expect(qualitySince(DEFAULT_QUALITY_FILTER, now, "UTC").toISOString()).toBe("2026-11-11T12:00:00.000Z");
    expect(qualitySince({ ...DEFAULT_QUALITY_FILTER, from: "2026-12-03" }, now, "UTC").toISOString()).toBe("2026-12-03T00:00:00.000Z");
  });
});

const r = (id: CheckResult["id"], status: CheckResult["status"], basis: CheckResult["basis"] = "recorded", messageId?: string): CheckResult =>
  ({ id, status, basis, level: "warning", ...(messageId ? { messageId } : {}) });

/** One conversation's checks: the given results, every other check n/a. */
function conv(id: string, results: CheckResult[], recorded = 1): ConversationChecks {
  const all = [...results, ...CHECK_IDS.filter((c) => !results.some((x) => x.id === c)).map((c) => r(c, "na"))];
  return {
    conversationId: id, channel: "testlab", isTest: false, playbookSource: "recorded", replies: 3, recorded, results: all,
    verdicts: Object.fromEntries(CHECK_IDS.map((c) => [c, verdictOf(all.filter((x) => x.id === c))])) as ConversationChecks["verdicts"],
  };
}
const meta = (ids: string[]) => new Map(ids.map((id, i) => [id, { id, createdAt: new Date(Date.UTC(2026, 11, 1 + i)), leadName: `Lead ${i}`, company: null }]));

describe("countQuality", () => {
  it("counts confirmed problems and possible ones apart, ranks by problems only, and leaves playbook_changed out", () => {
    const list = [
      // a: a recorded price problem, and a possible question problem.
      conv("a", [r("price_allowed", "fail", "recorded", "m1"), r("question_budget", "fail", "inferred", "m2")]),
      // b: an agent-reported card problem, and a possible question problem; the playbook changed (not a problem).
      conv("b", [r("card_steps", "fail", "agent_reported", "m3"), r("question_budget", "fail", "inferred"), r("playbook_changed", "fail")]),
      // c: two possible lookups (one conversation, one count) and a can't tell.
      conv("c", [r("lookup_before_claim", "fail", "inferred", "m4"), r("lookup_before_claim", "fail", "inferred", "m5"), r("opening_chat", "cant_tell", "inferred")]),
      // d: a recorded price problem that also has an inferred one: confirmed wins.
      conv("d", [r("price_allowed", "fail", "inferred"), r("price_allowed", "fail", "recorded", "m6")], 0),
      // e: clean.
      conv("e", [r("opening_chat", "pass")], 0),
    ];
    const q = countQuality(list, meta(["a", "b", "c", "d", "e"]));
    expect(q.withProblems).toBe(3); // a, b, d (c has possible ones only)
    expect(q.recorded).toBe(3);
    expect(q.rows.map((x) => [x.id, x.problems, x.possible])).toEqual([
      ["price_allowed", 2, 0],
      ["card_steps", 1, 0],
      ["question_budget", 0, 2],
      ["lookup_before_claim", 0, 1],
    ]);
    expect(q.caught).toEqual([]);
    expect(q.quiet).toEqual(["opening", "step_order", "figures_sourced", "handoff_rule"]);
    expect(q.quiet.length + q.rows.length).toBe(visibleRows(false).length);
    const price = q.rows[0];
    expect(price).toMatchObject({ conversations: 5, cantTell: 0, pass: 0, na: 3, caught: 0 });
    // Newest first (d started after a).
    expect(price.hits.map((h) => [h.conversationId, h.messageId, h.possible])).toEqual([["d", "m6", false], ["a", "m1", false]]);
    const lookups = q.rows.find((x) => x.id === "lookup_before_claim")!;
    expect(lookups.hits).toEqual([expect.objectContaining({ conversationId: "c", messageId: "m4", possible: true })]);
  });

  it("the two opening checks are one row: a conversation failing either (or both) counts once", () => {
    const q = countQuality([
      conv("a", [r("opening_chat", "fail", "recorded", "o1"), r("opening_call", "fail", "inferred", "o2")]),
      conv("b", [r("opening_call", "fail", "inferred", "o3")]),
      conv("c", [r("opening_chat", "pass"), r("opening_call", "na")]),
    ], meta(["a", "b", "c"]));
    expect(q.rows.map((x) => [x.id, x.problems, x.possible])).toEqual([["opening", 1, 1]]);
    expect(q.rows[0].hits.map((h) => [h.conversationId, h.messageId, h.possible])).toEqual([["b", "o3", true], ["a", "o1", false]]);
    expect(q.rows[0]).toMatchObject({ conversations: 3, pass: 1 });
  });

  it("objection_recorded is staff only: not a row for account users, not in their problem count", () => {
    const list = [conv("a", [r("objection_recorded", "fail", "recorded", "x")])];
    const user = countQuality(list, meta(["a"]));
    expect(user.withProblems).toBe(0);
    expect(user.rows).toEqual([]);
    expect([...user.quiet, ...user.rows.map((x) => x.id)]).not.toContain("objection_recorded");
    const staff = countQuality(list, meta(["a"]), { staff: true });
    expect(staff.withProblems).toBe(1);
    expect(staff.rows.map((x) => x.id)).toEqual(["objection_recorded"]);
    expect(STAFF_ONLY_ROWS.has("objection_recorded")).toBe(true);
  });

  it("a figure the guard fixed before sending is caught, not a problem; an unsourced amount in a sent reply still counts", () => {
    const guard = (g: string, m: string): CheckResult => ({ ...r("figures_sourced", "fail", "recorded", m), level: "info", detail: { guard: g, figures: 1 } });
    expect(caughtBeforeBuyer(guard("figures_rewrite", "x"))).toBe(true);
    expect(caughtBeforeBuyer(r("figures_sourced", "fail", "inferred", "x"))).toBe(false);
    expect(caughtBeforeBuyer({ ...r("question_budget", "fail", "agent_reported"), level: "info", detail: { rule: "asked_over_twice" } })).toBe(false);
    const q = countQuality([
      conv("a", [guard("figures_rewrite", "g1")]),
      conv("b", [guard("figures_removed", "g2"), r("figures_sourced", "fail", "inferred", "f2")]),
      conv("c", [guard("figures_handoff", "g3")]),
      conv("d", [{ ...r("question_budget", "fail", "agent_reported"), level: "info", detail: { rule: "asked_over_twice" } }]),
    ], meta(["a", "b", "c", "d"]));
    // Only d's (it reached the buyer) is a problem.
    expect(q.withProblems).toBe(1);
    expect(q.rows.map((x) => [x.id, x.problems, x.possible])).toEqual([["question_budget", 1, 0], ["figures_sourced", 0, 1]]);
    expect(q.caught.map((x) => [x.id, x.caught])).toEqual([["figures_sourced", 3]]);
    expect(q.caught[0].caughtHits.map((h) => [h.conversationId, h.messageId])).toEqual([["c", "g3"], ["b", "g2"], ["a", "g1"]]);
    expect(q.quiet).not.toContain("figures_sourced");
  });

  it("counts conversations that started before replies were recorded", () => {
    const m = new Map([
      ["old", { id: "old", createdAt: new Date("2026-12-01T10:00:00Z"), leadName: "A", company: null }],
      ["new", { id: "new", createdAt: new Date("2026-12-11T09:00:00Z"), leadName: "B", company: null }],
    ]);
    expect(TRACE_RECORDING_SINCE.toISOString()).toBe("2026-12-11T00:00:00.000Z");
    expect(countQuality([conv("old", []), conv("new", [])], m).beforeRecording).toBe(1);
  });

  it("nothing checked: no rows, every visible row quiet", () => {
    const q = countQuality([], new Map());
    expect(q).toEqual({ withProblems: 0, recorded: 0, beforeRecording: 0, rows: [], caught: [], quiet: visibleRows(false) });
    expect(visibleRows(false)).not.toContain("objection_recorded");
    expect(visibleRows(true)).toEqual([...QUALITY_ROWS]);
  });
});
