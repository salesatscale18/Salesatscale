/**
 * The update scenario with run 2 REPLAYED (scripts/eval-analysis.ts --replay-run2): the free setup (run 1 replayed
 * from the 13 Dec baseline, the owner's decisions, the source changes), then run 2 answered by ScriptedPipelineLlm
 * from the paid run-2 recordings of 14 Dec 2026 (tests/fixtures/analysis/update-2026-12-14, v7 and v8, companies A and
 * B). No model is called. Scored with the token matcher, with the seller view: what the review page holds after run 2.
 *
 * The expected numbers below describe TODAY's behaviour of the code on these recordings (and the token matcher's
 * verdicts, which include wrong "yes" answers), not a target. Update them when the code or the matcher changes on
 * purpose.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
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

let t: Awaited<ReturnType<typeof createTestDb>>;
const reports: Record<string, UpdateReport> = {};

beforeAll(async () => {
  t = await createTestDb();
  const db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-upd-replay", email: "upd-replay@x.test", firstName: "U", role: "super_admin" }).returning();
  const actor = { userId: me.id, actingAs: false };
  for (const [prompt, id] of CASES) {
    const { company, key, update } = COMPANIES[id];
    expect(recordedPrompt(read(UPDATE_RUN2_DIR, prompt, "meta.json"))).toBe(prompt);
    const run1 = read<Recording>(UPDATE_BASELINE_DIR, `company-${id}`, "recording.json");
    const run2 = read<Recording>(UPDATE_RUN2_DIR, prompt, `company-${id}`, "recording-run2.json");
    const { seeded, decisions } = await prepareUpdate(db, actor, company, update, run1, new Date(Date.UTC(2026, 11, 14, 9)), ` ${prompt}`);
    await replaySecondRun(db, seeded, run2, prompt);
    const input = await updateInput(db, id, seeded, decisions);
    reports[`${prompt}-${id}`] = {
      ...(await scoreUpdate(input, update, key.mustNotAppear, tokenMatcher())),
      sellerView: await scoreSellerView(await reviewItems(db, seeded.accountId), input.earlier, tokenMatcher()),
    };
  }
}, 120_000);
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
    for (const [prompt, id] of CASES) {
      const v = reports[`${prompt}-${id}`].sellerView!;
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
  });

  // Today's numbers (token matcher), not a target.
  it("v7, company A", () => {
    expect(short(reports["v7-a"])).toEqual({
      modelReturned: { removed: 2, waiting: 0 },
      review: { total: 41, own: 25, carried: 16, live: 41, liveOwn: 25, liveCarried: 16, ownRemoved: 0 },
      duplicates: ["field own+carried", "field carried+carried", "objection own+carried", "play_content/existing_solution own+carried"],
      removedVisible: 2, caughtByCode: 0,
      waiting: ["not returned", "not returned", "not returned", "not returned"],
    });
  });

  it("v7, company B", () => {
    expect(short(reports["v7-b"])).toEqual({
      modelReturned: { removed: 1, waiting: 3 },
      review: { total: 30, own: 18, carried: 12, live: 30, liveOwn: 18, liveCarried: 12, ownRemoved: 0 },
      duplicates: ["field own+carried", "discovery_question own+carried", "limit own+carried", "never own+carried", "play_content/proof own+carried", "play_content/locked_in own+carried"],
      removedVisible: 1, caughtByCode: 0,
      waiting: ["not returned", "beside", "beside", "beside"],
    });
  });

  it("v8, company A", () => {
    expect(short(reports["v8-a"])).toEqual({
      modelReturned: { removed: 0, waiting: 0 },
      review: { total: 26, own: 6, carried: 20, live: 26, liveOwn: 6, liveCarried: 20, ownRemoved: 0 },
      duplicates: ["field own+carried", "play_content/locked_in own+carried"],
      removedVisible: 0, caughtByCode: 0,
      waiting: ["not returned", "not returned", "not returned", "not returned"],
    });
  });

  it("v8, company B: the model returned all four waiting items, each word for word, so each replaced its carried row", () => {
    expect(short(reports["v8-b"])).toEqual({
      modelReturned: { removed: 0, waiting: 4 },
      review: { total: 22, own: 16, carried: 6, live: 22, liveOwn: 16, liveCarried: 6, ownRemoved: 0 },
      duplicates: ["field own+carried", "never own+carried", "play_content/locked_in own+carried"],
      removedVisible: 0, caughtByCode: 0,
      waiting: ["replaced", "replaced", "replaced", "replaced"],
    });
    expect(reports["v8-b"].sellerView!.waitingReplaced.items.every((w) => w.returnedAs?.sameTarget && w.returnedAs.updates === null)).toBe(true);
  });
});
