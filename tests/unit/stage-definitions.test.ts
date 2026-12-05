/**
 * Stage definitions, chat and shared side (plan step 6): the playbook's `stages` (lib/sales-core/stages.ts) is checked
 * on save and compared between versions; the V2 chat stage block applies a company's title, goal and questions last.
 * A stored skip is accepted by the validator but nothing acts on it yet. With no overrides the block is as before,
 * byte for byte. Pure; no database.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook } from "@/db/schema";
import { defaultPlaybook, parsePlaybookRows, type PlaybookRowsInput } from "@/lib/agent/playbook";
import { parsePlaybookStages, stagesOf } from "@/lib/agent/stage-definitions";
import { deriveStage, NO_STAGE_FACTS, type StageFacts, type StageInput } from "@/lib/agent/core/stage";
import { NO_DONE, stageBlockV2 } from "@/lib/agent/v2/stage";
import { diffVersions } from "@/lib/agent/version-diff";
import { DEFAULT_STAGES, resolveStages, stageQuestionsLine, withStageDefinitions, type StageOverrides } from "@/lib/sales-core";

const at = "2026-12-05T10:00:00Z";
const v = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: at });
const KNOWN = { business_type: v("Restaurant"), sites: v("2") };
const ASKED = { _price_asked: v("yes") };
const CONFIRMED = { _recommendation_confirmed: v("yes") };
const askedN = (n: number) => ({ _asked_business_type: v(String(n)) });

const base = defaultPlaybook("Polar", 500);
const withStages = (stages: unknown): Playbook => ({ ...base, stages } as Playbook);

const input = (playbook: Playbook, over: Partial<StageInput> = {}): StageInput => ({
  ...NO_STAGE_FACTS, playbook, fields: {}, objections: [], agentMessages: 1, ...over,
});

const FACTS: StageFacts[] = [
  NO_STAGE_FACTS,
  { ...NO_STAGE_FACTS, quote: "awaiting_approval" },
  { ...NO_STAGE_FACTS, quote: "ready" },
  { ...NO_STAGE_FACTS, quote: "ready", orderForm: "sent" },
  { ...NO_STAGE_FACTS, quote: "ready", orderForm: "sent", signed: true, paid: true },
];
const FIELDS: Record<string, DealFieldValue>[] = [{}, KNOWN, ASKED, { ...ASKED, ...KNOWN }, CONFIRMED, askedN(3), { ...askedN(1), ...KNOWN }];
function* matrix(): Generator<StageInput> {
  for (const facts of FACTS) for (const fields of FIELDS) for (const agentMessages of [0, 1, 2]) yield input(base, { ...facts, fields, agentMessages });
}

describe("V2 chat: the stage block with no definitions is today's, byte for byte", () => {
  it("absent, {}, null, invalid, defaults stored explicitly and skips (accepted, not acted on) change nothing", () => {
    const same = [
      withStages(undefined), withStages({}), withStages(null), withStages("recommend"),
      withStages({ open: { title: "Open" }, recommend: { goal: DEFAULT_STAGES[2]!.goal } }),
      withStages({ open: { skip: true }, understand: { skip: true }, recommend: { skip: true } }),
    ];
    for (const i of matrix()) {
      const today = stageBlockV2({ ...i, done: NO_DONE });
      for (const pb of same) {
        expect(stageBlockV2({ ...i, playbook: pb, done: NO_DONE })).toEqual(today);
        expect(deriveStage({ ...i, playbook: pb })).toEqual(deriveStage(i));
      }
    }
  });
});

describe("V2 chat: a company's title, goal and questions on a real stage block", () => {
  const overrides: StageOverrides = {
    recommend: { title: "Suggest a set", goal: "Suggest the one set that fits, in plain words.", questions: ["Which brand of fridges do you use?", "Who installs your equipment?"] },
  };
  const blockInput = { ...input(base, { fields: { ...KNOWN, ...askedN(1) } }), done: NO_DONE };

  it("withStageDefinitions renames the header, puts the goal under it and the questions before 'Moves on when:'", () => {
    const raw = stageBlockV2(blockInput).block;
    expect(raw.split("\n")[0]).toBe("## Stage now: 3 Recommend");
    const stages = resolveStages(overrides);
    const out = withStageDefinitions(raw, stages).split("\n");
    expect(out[0]).toBe("## Stage now: 3 Suggest a set");
    expect(out[1]).toBe("Goal of this stage: Suggest the one set that fits, in plain words.");
    const moves = out.findIndex((l) => l.startsWith("Moves on when:"));
    expect(moves).toBeGreaterThan(1);
    expect(out[moves - 1]).toBe(stageQuestionsLine(stages[2]!));
    expect(out[moves - 1]).toBe('Also ask, when it fits (each at most once, without insisting; never needed for the quote, so never hold the quote back for them): "Which brand of fridges do you use?"; "Who installs your equipment?"');
    // Everything else as it was, in order.
    expect(out.filter((_, i) => i !== 0 && i !== 1 && i !== moves - 1)).toEqual(raw.split("\n").slice(1));
  });

  it("stageBlockV2 applies them itself, from the playbook's stages, once", () => {
    const raw = stageBlockV2(blockInput).block;
    const applied = stageBlockV2({ ...blockInput, playbook: withStages(overrides) }).block;
    expect(applied).toBe(withStageDefinitions(raw, resolveStages(overrides)));
    expect(withStageDefinitions(applied, resolveStages(overrides))).toBe(applied);
    // Another stage's overrides leave this block alone.
    expect(stageBlockV2({ ...blockInput, playbook: withStages({ understand: { title: "Discover" } }) }).block).toBe(raw);
  });

  it("a later stage keeps its number when renamed", () => {
    const b = stageBlockV2({ ...input(withStages({ quote_close: { title: "Price it" } }), { fields: { ...CONFIRMED, ...KNOWN } }), done: NO_DONE }).block;
    expect(b.split("\n")[0]).toBe("## Stage now: 4 Price it");
  });
});

describe("playbook stages: validation and Compare", () => {
  const rows = (over: Partial<PlaybookRowsInput> = {}): PlaybookRowsInput => ({
    agentName: "Maya", goal: "Sell sensors.", tone: "Short.", outcomes: { orderForm: true, bankTransfer: false, meeting: false },
    fields: [], objections: [], maxDiscount: "5", offerMeetingWhen: "", handOffWhen: "", neverDo: [], ...over,
  });

  it("parsePlaybookStages stores what is overridden (trimmed); absent, null and {} store nothing", () => {
    const errors: Record<string, string> = {};
    expect(parsePlaybookStages({ recommend: { skip: true }, understand: { title: " Discover ", questions: [" Which brand? "] } }, errors))
      .toEqual({ recommend: { skip: true }, understand: { title: "Discover", questions: ["Which brand?"] } });
    expect(parsePlaybookStages(undefined, errors)).toBeUndefined();
    expect(parsePlaybookStages(null, errors)).toBeUndefined();
    expect(parsePlaybookStages({}, errors)).toBeUndefined();
    expect(errors).toEqual({});
  });

  it("invalid input is refused, keyed stages.<id>[.<field>]", () => {
    const errors: Record<string, string> = {};
    expect(parsePlaybookStages({ quote_close: { skip: true }, demo: {}, open: { title: "" }, understand: { movesOnWhen: "x" } }, errors)).toBeUndefined();
    expect(Object.keys(errors).sort()).toEqual(["stages.demo", "stages.open.title", "stages.quote_close.skip", "stages.understand.movesOnWhen"]);
    const whole: Record<string, string> = {};
    parsePlaybookStages(["recommend"], whole);
    expect(Object.keys(whole)).toEqual(["stages"]);
  });

  it("parsePlaybookRows: stages sent are checked and stored; not sent, the key is absent; invalid refuses the save", () => {
    const ok = parsePlaybookRows(rows({ stages: { recommend: { skip: true } } }));
    expect(ok.ok && ok.value.stages).toEqual({ recommend: { skip: true } });
    const none = parsePlaybookRows(rows());
    expect(none.ok && "stages" in none.value).toBe(false);
    const empty = parsePlaybookRows(rows({ stages: {} }));
    expect(empty.ok && "stages" in empty.value).toBe(false);
    const bad = parsePlaybookRows(rows({ stages: { after: { skip: true } } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors)).toEqual(["stages.after.skip"]);
  });

  it("stagesOf resolves a stored playbook (absent: the defaults)", () => {
    expect(stagesOf(base)).toEqual(DEFAULT_STAGES);
    expect(stagesOf(null)).toEqual(DEFAULT_STAGES);
    expect(stagesOf(withStages({ open: { skip: true } }))[0]!.skipped).toBe(true);
  });

  const version = (playbook: Playbook) => ({ playbook, model: "m", effort: "medium", voiceSettings: null });
  const diff = (a: Playbook, b: Playbook) => diffVersions(version(a), version(b), { platformDetails: false, voiceModel: { before: "x", after: "x" } });
  const text = (segs: { text: string }[] | null) => (segs ?? []).map((s) => s.text).join("");

  it("a change is a row under Conversation stages, named by the stage's number and default title", () => {
    const rows = diff(withStages({ understand: { questions: ["Which brand?"] } }), withStages({
      recommend: { skip: true }, understand: { title: "Discover", questions: ["Which brand?", "Who installs?"] }, open: { goal: "Say hello." },
    }));
    expect(rows.map((r) => [r.area, r.item, r.kind])).toEqual([
      ["stages", "1 Open · goal", "changed"],
      ["stages", "2 Understand · title", "changed"],
      ["stages", "2 Understand · extra question 2", "added"],
      ["stages", "3 Recommend · skipped", "changed"],
    ]);
    expect([text(rows[1]!.before), text(rows[1]!.after)]).toEqual(["Understand", "Discover"]);
    expect([text(rows[3]!.before), text(rows[3]!.after)]).toEqual(["No", "Yes"]);
  });

  it("absent and the defaults stored explicitly compare equal; nothing shows under Other", () => {
    expect(diff(base, withStages({ open: { title: "Open" }, recommend: { goal: DEFAULT_STAGES[2]!.goal } }))).toEqual([]);
    expect(diff(withStages({ recommend: { skip: true } }), withStages({ recommend: { skip: true } }))).toEqual([]);
  });
});
