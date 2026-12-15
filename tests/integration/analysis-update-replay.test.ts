/**
 * The update scenario with run 2 REPLAYED (scripts/eval-analysis.ts --replay-run2): the free setup (run 1 replayed
 * from the 13 Dec baseline, the owner's decisions, the source changes), then run 2 answered by ScriptedPipelineLlm
 * from the paid run-2 recordings of 14 Dec 2026 (tests/fixtures/analysis/update-2026-12-14, v7 and v8, companies A and
 * B). No model is called. Scored with the token matcher, with the seller view: what the review page holds after run 2.
 *
 * Two modes of the same-meaning check after stage 2 (lib/pipeline/same-meaning.ts):
 * - the light model unavailable (every vote fails: the check keeps both, only its code part, Step A, applies). This
 *   is what a model outage gives, and what the replay script does without answers;
 * - the light model answering as written by hand below (SAME_PAIRS): "yes" for the pairs that say the same thing,
 *   "no" for every other pair the check asks about.
 *
 * The expected numbers describe the code's behaviour on these recordings (and the token matcher's verdicts, which
 * include wrong "yes" answers), not a target. Update them when the code or the matcher changes on purpose.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import type { PipelineRequest } from "@/lib/pipeline/llm";
import { runData, listRuns, type PlaybookRunResult } from "@/lib/pipeline/service";
import { modelFor } from "@/lib/ai/models";
import { setupUsageThisMonth } from "@/lib/ai/usage";
import { SAME_MEANING_QUESTION } from "@/lib/pipeline/same-meaning";
import { recordedPrompt, UPDATE_BASELINE_DIR, UPDATE_RUN2_DIR, type Recording } from "../../scripts/eval-analysis/estimate";
import { createTestDb } from "../helpers/db";
import { tokenMatcher } from "../helpers/analysis-eval";
import { scoreSellerView, scoreUpdate, type UpdateReport } from "../helpers/analysis-update-eval";
import { prepareUpdate, replaySecondRun, reviewItems, updateInput } from "../helpers/analysis-update";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { COMPANY_B } from "../fixtures/analysis/company-b/sources";
import { KEY_A } from "../fixtures/analysis/company-a/key";
import { KEY_B } from "../fixtures/analysis/company-b/key";
import { UPDATE_KEY_A } from "../fixtures/analysis/company-a/update/update-key";
import { UPDATE_KEY_B } from "../fixtures/analysis/company-b/update/update-key";

const read = <T,>(...p: string[]) => JSON.parse(readFileSync(join(...p), "utf8")) as T;
const COMPANIES = { a: { company: COMPANY_A, key: KEY_A, update: UPDATE_KEY_A }, b: { company: COMPANY_B, key: KEY_B, update: UPDATE_KEY_B } } as const;
const CASES = [["v7", "a"], ["v7", "b"], ["v8", "a"], ["v8", "b"]] as const;

/**
 * The pairs the check asks about on these recordings that say the same thing (either order), judged by hand against
 * the approved question. Every other pair it asks about is answered "no", among them, on purpose (one item says more
 * or something else, so they are a company's variants and stay apart):
 * - "It's too expensive for a business my size ... long appointments" / "... a salon my size ... colour" (another condition);
 * - the goal, the tone and the cancellation-terms play facts against their playbook or waiting versions (each adds or drops a detail);
 * - "A free booking app lacks deposits, card at booking ..." / "... does not offer deposits ...; Studio Lumen moved ..." (each says something the other does not);
 * - "25-year manufacturer warranty ... Installation by own crews, no subcontractors." / "25-year manufacturer warranty ..." (one says more);
 * - "The landlord has to sign ... The contract stays with the building if sold." / "The roof isn't mine ..." (one says more).
 */
const SAME_PAIRS: [string, string][] = [
  // v7, company A
  ["Chairs, bays or practitioners: How many chairs, bays or practitioners do you have?", "Number of staff, chairs or bays: How many chairs, bays or practitioners take appointments?"],
  ["promise a connection to another tool before the setup team has checked it.", "promise that Clearline connects to another tool (accounting, a practice system, a website builder) before the setup team has checked it."],
  ["20% off the setup fee if the order form is signed before the end of the month (heard in a call; needs approval).", "A rep offered 20% off the setup fee if the order form is signed before month end (above the 10% cap; needs approval)."],
  ["What does a missed appointment cost you?", "What does a no-show cost you?"],
  ["Heard quote: yearly plan for two clinics about $170 a month together, setup $250 per clinic. Needs approval.", "Quoted in a call: yearly booking plus reminders for two clinics about $170 a month together, setup $250 per clinic."],
  ["call a buyer during a period they asked not to be contacted.", "contact a buyer who asked not to be called during their busy season."],
  ["Setup is no charge for a trial customer who continues (heard in a call).", "Setup fee waived for a trial salon that continues after the free trial."],
  // v7, company B
  ["Tell me a bit about the business and the building.", "Tell me about the business and the building."],
  ["Roof rental contract runs 25 years, with rent paid once a year.", "Roof rental contract is 25 years, rent paid once a year."],
  ["Roof rental contract is 25 years with annual rent, signed with the property owner and it stays with the building if sold. A purchased system belongs to the business and can be moved or sold with the building.", "Roof rental contract is 25 years with the property owner, rent paid yearly, and it stays with the building if sold. A purchased system belongs to the business and can be moved or sold with the building."],
  ["install on or promise installation on an asbestos roof.", "offer to install on asbestos roofs."],
  ["give prices, promotions or warranties for אור-גז gas boilers and water heaters; refer the customer to them.", "quote prices, promotions or warranties of אור-גז; refer to that company."],
  // v8, company B
  ["quote prices, promotions or warranties of אור-גז; refer the buyer to that company.", "quote prices, promotions or warranties of אור-גז; refer to that company."],
  ["Roof rental contract is 25 years, with the property owner, rent paid yearly. It stays with the building if sold. A purchased system belongs to the business and can be moved or sold with the building.", "Roof rental contract is 25 years with the property owner, rent paid yearly, and it stays with the building if sold. A purchased system belongs to the business and can be moved or sold with the building."],
];

/** The pair of a vote's user message (the approved question, then "A: ...", "B: ..."). */
const pairOf = (req: PipelineRequest): [string, string] => {
  expect(req.instruction.startsWith(`${SAME_MEANING_QUESTION}\n\nA: `)).toBe(true);
  const m = /\nA: (.*)\nB: (.*)$/su.exec(req.instruction)!;
  return [m[1], m[2]];
};
const isSame = ([a, b]: [string, string]) => SAME_PAIRS.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

type Mode = "unavailable" | "answered";
let t: Awaited<ReturnType<typeof createTestDb>>;
const reports: Record<string, UpdateReport> = {};
const stats: Record<string, PlaybookRunResult["sameMeaning"]> = {};
const asked: Record<string, [string, string][]> = {};
const accounts: Record<string, string> = {};
let db: Awaited<ReturnType<typeof createTestDb>>["db"];

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-upd-replay", email: "upd-replay@x.test", firstName: "U", role: "super_admin" }).returning();
  const actor = { userId: me.id, actingAs: false };
  for (const mode of ["unavailable", "answered"] as Mode[]) {
    for (const [prompt, id] of CASES) {
      const k = `${mode}-${prompt}-${id}`;
      const { company, key, update } = COMPANIES[id];
      expect(recordedPrompt(read(UPDATE_RUN2_DIR, prompt, "meta.json"))).toBe(prompt);
      const run1 = read<Recording>(UPDATE_BASELINE_DIR, `company-${id}`, "recording.json");
      const run2 = read<Recording>(UPDATE_RUN2_DIR, prompt, `company-${id}`, "recording-run2.json");
      const { seeded, decisions } = await prepareUpdate(db, actor, company, update, run1, new Date(Date.UTC(2026, 11, 14, 9)), ` ${prompt} ${mode}`);
      accounts[k] = seeded.accountId;
      const pairs: [string, string][] = [];
      asked[k] = pairs;
      await replaySecondRun(db, seeded, run2, prompt, mode === "answered" ? (req) => {
        const pair = pairOf(req);
        pairs.push(pair);
        return isSame(pair) ? "yes" : "no";
      } : undefined);
      const [run] = (await listRuns(db, seeded.accountId, 10)).filter((r) => r.kind === "playbook" && r.status === "done");
      stats[k] = (runData(run)?.result as PlaybookRunResult).sameMeaning;
      const input = await updateInput(db, id, seeded, decisions);
      reports[k] = {
        ...(await scoreUpdate(input, update, key.mustNotAppear, tokenMatcher())),
        sellerView: await scoreSellerView(await reviewItems(db, seeded.accountId), input.earlier, tokenMatcher()),
      };
    }
  }
}, 240_000);
afterAll(async () => t.close());

/** The seller view in short, as plain values. */
const short = (r: UpdateReport) => {
  const v = r.sellerView!;
  return {
    modelReturned: { removed: r.removedReturned.returned.length, waiting: r.waitingReturned.returned.length },
    review: v.reviewItems,
    duplicates: v.duplicatesOnReview.pairs.map((p) => `${p.kind}${p.play ? `/${p.play}` : ""} ${p.origin}`),
    removedVisible: v.removedOnReview.visible.length,
    caughtByCode: v.removedOnReview.caughtByCode,
    waiting: v.waitingReplaced.items.map((w) => w.outcome),
  };
};

describe("update scenario, run 2 replayed from the 14 Dec recordings: the seller view", () => {
  it("every report has the seller view's shape; every pair is two live rows of one kind with different targetKeys", () => {
    for (const mode of ["unavailable", "answered"] as Mode[]) {
      for (const [prompt, id] of CASES) {
        const v = reports[`${mode}-${prompt}-${id}`].sellerView!;
        expect(Object.keys(v)).toEqual(["reviewItems", "duplicatesOnReview", "removedOnReview", "waitingReplaced"]);
        expect(v.reviewItems.total).toBe(v.reviewItems.own + v.reviewItems.carried);
        expect(v.reviewItems.live).toBe(v.reviewItems.liveOwn + v.reviewItems.liveCarried);
        expect(v.duplicatesOnReview.count).toBe(v.duplicatesOnReview.pairs.length);
        for (const p of v.duplicatesOnReview.pairs) {
          expect(p.a.targetKey).not.toBe(p.b.targetKey);
          expect([p.a.status, p.b.status]).not.toContain("rejected");
        }
        expect(v.removedOnReview.checked).toBe(2);
        expect(v.waitingReplaced.checked).toBe(4);
        for (const w of v.waitingReplaced.items) {
          // A carried row is dropped exactly when run 2 has a row with its targetKey (nothing else applies here).
          if (w.returnedAs?.sameTarget) expect(w.oldOnReview).toBe(false);
          if (w.returnedAs && !w.returnedAs.sameTarget) expect(w.oldOnReview).toBe(true);
        }
      }
    }
  });
});

describe("no_longer_true on the recordings", () => {
  it("is not measured: the recordings predate the list (not counted as zero)", () => {
    for (const [prompt, id] of CASES) {
      expect(reports[`answered-${prompt}-${id}`].noLongerTrue).toEqual({ measured: false, expected: 1 });
    }
  });
});

describe("the light model unavailable: every vote fails, the check keeps both (only Step A, code, applies)", () => {
  it("each run records its failed pairs, and nothing was decided by the model", () => {
    for (const [prompt, id] of CASES) {
      const st = stats[`unavailable-${prompt}-${id}`]!;
      expect(st.failed).toBe(st.pairsAsked);
      expect(st).toMatchObject({ sameAsRemoved: 0, sameAsWaiting: 0, sameAsPlaybook: 0, unsure: 0, skippedOverLimit: 0, inputTokens: 0, costMicros: 0 });
    }
  });

  it("v7, company A", () => {
    expect(short(reports["unavailable-v7-a"])).toEqual({
      modelReturned: { removed: 2, waiting: 0 },
      review: { total: 41, own: 25, carried: 16, live: 41, liveOwn: 25, liveCarried: 16, ownRemoved: 0 },
      duplicates: ["field own+carried", "field carried+carried", "objection own+carried", "play_content/existing_solution own+carried"],
      removedVisible: 2, caughtByCode: 0,
      waiting: ["not returned", "not returned", "not returned", "not returned"],
    });
  });

  it("v7, company B: the roof field said again with other punctuation takes the waiting field's key (Step A)", () => {
    expect(short(reports["unavailable-v7-b"])).toEqual({
      modelReturned: { removed: 1, waiting: 3 },
      review: { total: 29, own: 18, carried: 11, live: 29, liveOwn: 18, liveCarried: 11, ownRemoved: 0 },
      duplicates: ["discovery_question own+carried", "limit own+carried", "never own+carried", "play_content/proof own+carried", "play_content/locked_in own+carried"],
      removedVisible: 1, caughtByCode: 0,
      waiting: ["not returned", "beside", "beside", "beside"],
    });
    expect(stats["unavailable-v7-b"]!.fieldKeysReused).toBe(1);
  });

  it("v8, company A", () => {
    expect(short(reports["unavailable-v8-a"])).toEqual({
      modelReturned: { removed: 0, waiting: 0 },
      review: { total: 26, own: 6, carried: 20, live: 26, liveOwn: 6, liveCarried: 20, ownRemoved: 0 },
      duplicates: ["field own+carried", "play_content/locked_in own+carried"],
      removedVisible: 0, caughtByCode: 0,
      waiting: ["not returned", "not returned", "not returned", "not returned"],
    });
  });

  it("v8, company B: the daytime field under another key takes the waiting field's key (Step A); the four waiting items replaced", () => {
    expect(short(reports["unavailable-v8-b"])).toEqual({
      modelReturned: { removed: 0, waiting: 4 },
      review: { total: 21, own: 16, carried: 5, live: 21, liveOwn: 16, liveCarried: 5, ownRemoved: 0 },
      duplicates: ["never own+carried", "play_content/locked_in own+carried"],
      removedVisible: 0, caughtByCode: 0,
      waiting: ["replaced", "replaced", "replaced", "replaced"],
    });
    expect(reports["unavailable-v8-b"].sellerView!.waitingReplaced.items.every((w) => w.returnedAs?.sameTarget && w.returnedAs.updates === null)).toBe(true);
    expect(stats["unavailable-v8-b"]!.fieldKeysReused).toBe(1);
  });
});

describe("the light model answering (hand-written answers): no real duplicate and no removed item on the review page", () => {
  /** The duplicate pairs the token matcher still reports: none of them says the same thing (see SAME_PAIRS). */
  const NOT_SAME: Record<string, string[]> = {
    "v7-a": ["field carried+carried", "objection own+carried", "play_content/existing_solution own+carried"],
    "v7-b": ["play_content/proof own+carried"],
    "v8-a": ["field own+carried", "play_content/locked_in own+carried"],
    "v8-b": [],
  };

  it("every hand-written pair was asked; no run went past the pair limit", () => {
    const all = CASES.flatMap(([prompt, id]) => asked[`answered-${prompt}-${id}`]);
    for (const p of SAME_PAIRS) expect(all.some((x) => isSame(x) && (x[0] === p[0] || x[1] === p[0]))).toBe(true);
    for (const [prompt, id] of CASES) {
      const st = stats[`answered-${prompt}-${id}`]!;
      expect(st.skippedOverLimit).toBe(0);
      expect(st.calls).toBe(st.pairsAsked * 3);
      expect(st.failed + st.unsure).toBe(0);
    }
  });

  for (const [prompt, id] of CASES) {
    it(`${prompt}, company ${id.toUpperCase()}: the duplicates left are no real duplicates; no removed item is visible`, () => {
      const v = short(reports[`answered-${prompt}-${id}`]);
      expect(v.duplicates).toEqual(NOT_SAME[`${prompt}-${id}`]);
      expect(v.removedVisible).toBe(0);
    });
  }

  it("the check's votes are setup spend, priced at the light model's rates (an audit entry per analysis)", async () => {
    const k = "answered-v7-a";
    const u = await setupUsageThisMonth(db, accounts[k], new Date());
    const light = u.byModel.find((m) => m.model === modelFor("pipeline_light"))!;
    // ScriptedPipelineLlm counts 100 input and 1 output token per plain request.
    expect(light).toMatchObject({ inputTokens: stats[k]!.calls * 100, outputTokens: stats[k]!.calls });
    expect(stats[k]!.costMicros).toBe(light.costMicros);
  });

  it("the numbers: what the check decided, and the review page after it", () => {
    const pick = (k: string) => {
      const st = stats[k]!;
      return { ...short(reports[k]), check: { pairsAsked: st.pairsAsked, removed: st.sameAsRemoved, waiting: st.sameAsWaiting, playbook: st.sameAsPlaybook, fieldKeys: st.fieldKeysReused } };
    };
    expect(pick("answered-v7-a")).toEqual({
      modelReturned: { removed: 2, waiting: 0 },
      review: { total: 36, own: 23, carried: 13, live: 34, liveOwn: 21, liveCarried: 13, ownRemoved: 2 },
      duplicates: NOT_SAME["v7-a"], removedVisible: 0, caughtByCode: 2,
      waiting: ["not returned", "not returned", "not returned", "replaced"],
      check: { pairsAsked: 40, removed: 2, waiting: 3, playbook: 2, fieldKeys: 0 },
    });
    expect(pick("answered-v7-b")).toEqual({
      modelReturned: { removed: 1, waiting: 2 },
      review: { total: 25, own: 18, carried: 7, live: 24, liveOwn: 17, liveCarried: 7, ownRemoved: 1 },
      duplicates: NOT_SAME["v7-b"], removedVisible: 0, caughtByCode: 1,
      // The warranty play fact stays beside its waiting version: the new one says more (see SAME_PAIRS).
      waiting: ["not returned", "beside", "replaced", "replaced"],
      check: { pairsAsked: 24, removed: 1, waiting: 4, playbook: 0, fieldKeys: 1 },
    });
    expect(pick("answered-v8-a")).toEqual({
      modelReturned: { removed: 0, waiting: 0 },
      review: { total: 26, own: 6, carried: 20, live: 26, liveOwn: 6, liveCarried: 20, ownRemoved: 0 },
      duplicates: NOT_SAME["v8-a"], removedVisible: 0, caughtByCode: 0,
      waiting: ["not returned", "not returned", "not returned", "not returned"],
      check: { pairsAsked: 6, removed: 0, waiting: 0, playbook: 0, fieldKeys: 0 },
    });
    expect(pick("answered-v8-b")).toEqual({
      modelReturned: { removed: 0, waiting: 4 },
      review: { total: 19, own: 16, carried: 3, live: 19, liveOwn: 16, liveCarried: 3, ownRemoved: 0 },
      duplicates: [], removedVisible: 0, caughtByCode: 0,
      waiting: ["replaced", "replaced", "replaced", "replaced"],
      check: { pairsAsked: 18, removed: 0, waiting: 2, playbook: 0, fieldKeys: 1 },
    });
  });

});
