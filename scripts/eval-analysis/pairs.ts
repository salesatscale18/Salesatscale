/**
 * Free: replays the recorded baseline (tests/fixtures/analysis/baseline-*) through the real pipeline code with the
 * scripted model, and lists every "same meaning?" pair the scoring can ask (tests/helpers/analysis-eval.ts), with the
 * token matcher's verdict. No model call. The pairs are what a grader is calibrated on (compare-graders.ts).
 *
 *   npx tsx scripts/eval-analysis/pairs.ts <baseline dir> <out.json>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { users } from "@/db/schema";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { analyzeSources } from "@/lib/pipeline/service";
import { createTestDb } from "../../tests/helpers/db";
import { overlapScore, scoreAnalysis, tokenMatcher, type Matcher } from "../../tests/helpers/analysis-eval";
import { loadEvalInput } from "../../tests/helpers/analysis-load";
import { createFixtureAccount, seedFixtureSources } from "../../tests/fixtures/analysis/seed";
import { COMPANY_A } from "../../tests/fixtures/analysis/company-a/sources";
import { KEY_A } from "../../tests/fixtures/analysis/company-a/key";
import { COMPANY_B } from "../../tests/fixtures/analysis/company-b/sources";
import { KEY_B } from "../../tests/fixtures/analysis/company-b/key";
import { replayInputs, type Recording } from "./estimate";

export type Pair = { company: string; a: string; b: string; overlap: number; token: boolean };

async function main() {
  const [dir, out] = process.argv.slice(2);
  const t = await createTestDb();
  const pairs = new Map<string, Pair>();
  try {
    const [admin] = await t.db.insert(users).values({ clerkId: "eval-pairs", email: "eval-pairs@x.test", firstName: "Eval", role: "super_admin" }).returning();
    const actor = { userId: admin.id, actingAs: false };
    for (const [id, company, key] of [["a", COMPANY_A, KEY_A], ["b", COMPANY_B, KEY_B]] as const) {
      const rec = JSON.parse(readFileSync(join(dir, `company-${id}`, "recording.json"), "utf8")) as Recording;
      const acc = await createFixtureAccount(t.db, actor, company);
      const seeded = await seedFixtureSources(t.db, actor, acc.id, company);
      const replies = replayInputs(rec, seeded.ids);
      const r = await analyzeSources(t.db, new ScriptedPipelineLlm(replies.map((x) => () => ({ tool: x }))), seeded.accountId, { store: null });
      if (r.failed) throw new Error(`replay failed for ${id}: ${r.failed}`);
      const input = await loadEvalInput(t.db, seeded, id);
      const tok = tokenMatcher();
      // Two passes list every pair: "never the same" walks all candidates, "always the same" reaches the answer and split questions.
      for (const verdict of [false, true]) {
        const m: Matcher = { same: async (a, b) => {
          const k = `${id}\u0000${a}\u0000${b}`;
          if (!pairs.has(k)) pairs.set(k, { company: id, a, b, overlap: Math.round(overlapScore(a, b) * 100) / 100, token: await tok.same(a, b) });
          return verdict;
        } };
        await scoreAnalysis(input, key, m);
      }
      console.log(`[pairs] company ${id}: ${input.facts.length} facts, ${input.suggestions.length} suggestions replayed`);
    }
  } finally { await t.close(); }
  const list = [...pairs.values()];
  writeFileSync(out, JSON.stringify(list, null, 1));
  console.log(`[pairs] ${list.length} pairs (${list.filter((p) => p.token).length} the token matcher accepts) -> ${out}`);
}
if (process.argv[1]?.endsWith("pairs.ts")) void main();
