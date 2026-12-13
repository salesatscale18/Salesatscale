/**
 * Reads what the pipeline stored for a fixture company into the scoring input (tests/helpers/analysis-eval.ts):
 * the corpus sources with their fixture keys, their sections, every fact, the latest run's suggestions (what the owner
 * reviews) and the run results. Read-only.
 */
import { eq } from "drizzle-orm";
import { knowledgeFacts } from "@/db/schema";
import type { Db } from "@/db/types";
import { CORPUS_STATUSES, latestSuggestions, listRuns, runData } from "@/lib/pipeline/service";
import type { FactsRunResult, PlaybookRunResult } from "@/lib/pipeline/service";
import { seededState, type SeededCompany } from "../fixtures/analysis/seed";
import type { EvalInput } from "./analysis-eval";

export async function loadEvalInput(db: Db, seeded: Pick<SeededCompany, "accountId" | "ids">, company: string): Promise<EvalInput> {
  const acc = seeded.accountId;
  const state = await seededState(db, acc, seeded.ids);
  const inCorpus = Object.entries(state.status).filter(([, st]) => (CORPUS_STATUSES as readonly string[]).includes(st)).map(([k]) => k);
  const sources = inCorpus.map((k) => ({ id: seeded.ids[k], key: k, kind: state.sections.find((x) => x.key === k)?.kind ?? "" }));
  const ids = new Set(sources.map((s) => s.id));
  const facts = await db.select().from(knowledgeFacts).where(eq(knowledgeFacts.accountId, acc));
  const { items } = await latestSuggestions(db, acc);
  const runs = await listRuns(db, acc, 50);
  return {
    company,
    sources,
    sections: state.sections.filter((x) => ids.has(x.sourceId)).map((x) => ({ sourceId: x.sourceId, locator: x.locator, text: x.text, heading: x.heading })),
    facts: facts.map((f) => ({ id: f.id, topic: f.topic, statement: f.statement, status: f.status, sourceId: f.sourceId, sourceLocator: f.sourceLocator })),
    suggestions: items.map((s) => ({ id: s.id, kind: s.kind, payload: s.payload, evidence: s.evidence, status: s.status })),
    runs: runs.map((r) => ({
      kind: r.kind as "facts" | "playbook", status: r.status,
      result: (runData(r)?.result as FactsRunResult | PlaybookRunResult | undefined) ?? null,
    })),
  };
}
