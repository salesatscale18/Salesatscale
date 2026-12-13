/**
 * Free: scores the recorded baseline again with answers a grader already gave for every pair (a lookup file), so a
 * grader can be changed without running the analysis again. A pair the lookup lacks counts as "not the same" and is counted.
 *
 *   npx tsx scripts/eval-analysis/rescore.ts <baseline dir> <lookup.json> <field>
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { users } from "@/db/schema";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { analyzeSources } from "@/lib/pipeline/service";
import { createTestDb } from "../../tests/helpers/db";
import { scoreAnalysis, type Matcher } from "../../tests/helpers/analysis-eval";
import { loadEvalInput } from "../../tests/helpers/analysis-load";
import { createFixtureAccount, seedFixtureSources } from "../../tests/fixtures/analysis/seed";
import { COMPANY_A } from "../../tests/fixtures/analysis/company-a/sources";
import { KEY_A } from "../../tests/fixtures/analysis/company-a/key";
import { COMPANY_B } from "../../tests/fixtures/analysis/company-b/sources";
import { KEY_B } from "../../tests/fixtures/analysis/company-b/key";
import { replayInputs, type Recording } from "./estimate";

async function main() {
  const [dir, lookupPath, field] = process.argv.slice(2);
  const rows = JSON.parse(readFileSync(lookupPath, "utf8")) as Record<string, unknown>[];
  const t = await createTestDb();
  try {
    const [admin] = await t.db.insert(users).values({ clerkId: "eval-rescore", email: "eval-rescore@x.test", firstName: "Eval", role: "super_admin" }).returning();
    const actor = { userId: admin.id, actingAs: false };
    for (const [id, company, key] of [["a", COMPANY_A, KEY_A], ["b", COMPANY_B, KEY_B]] as const) {
      const rec = JSON.parse(readFileSync(join(dir, `company-${id}`, "recording.json"), "utf8")) as Recording;
      const acc = await createFixtureAccount(t.db, actor, company);
      const seeded = await seedFixtureSources(t.db, actor, acc.id, company);
      await analyzeSources(t.db, new ScriptedPipelineLlm(replayInputs(rec, seeded.ids).map((x) => () => ({ tool: x }))), seeded.accountId, { store: null });
      const input = await loadEvalInput(t.db, seeded, id);
      const known = new Map(rows.filter((r) => r.company === id).map((r) => [`${r.a}\u0000${r.b}`, field === "label" ? r.label === "Y" : !!r[field]]));
      let unknown = 0;
      const m: Matcher = { same: async (a, b) => { const v = known.get(`${a}\u0000${b}`); if (v === undefined) unknown++; return v ?? false; } };
      const r = await scoreAnalysis(input, key, m);
      const line = Object.entries(r.kinds).map(([k, v]) => `${k} ${(v as { found: number }).found}/${(v as { expected: number }).expected}`).join(", ");
      console.log(`[rescore:${field}] company ${id}: ${line}; answers matched ${r.kinds.objections.answersMatched}; unknown pairs ${unknown}`);
    }
  } finally { await t.close(); }
}
if (process.argv[1]?.endsWith("rescore.ts")) void main();
