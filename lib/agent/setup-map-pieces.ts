/**
 * The setup map's analysis provider, STUB (setup map M1/M2, 15 Dec 2026). The Analysis session owns the real one
 * (its `setupMapData`, from call sheets: steps, endings, counted support, own names). Until it lands this stub gives
 * what main can already give, read-only, through lib/pipeline's own read functions (nothing in lib/pipeline changes):
 *
 * - the waiting suggestions (latestSuggestions: status "suggested"), each as a New piece with its evidence quotes
 *   (locateEvidence: title, kind, a link to the line), its support counted as the distinct sources in that evidence
 *   (calls "N of M" with M the run's calls in the corpus, or documents), and why it is approved one by one
 *   (suggestionRisk over mergePreview, the review page's own rule);
 * - every suggested question in its default home (Understand): the analysis gives no home step yet (plan G25);
 * - no step shares, own names, endings, "usually comes up in" or ordered moves: the analysis does not produce them yet;
 * - kinds the map has no place for (the sales goal, the opener, card facts and cards, catalog texts) are counted in
 *   `elsewhere` (the list page keeps them).
 *
 * Null when no playbook analysis has finished (latestSuggestions run: null). Never writes, never calls a model.
 */
import { and, count, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import { knowledgeFacts, sources } from "@/db/schema";
import { latestSuggestions, locateEvidence, mergePreview, runData, type PlaybookRunResult, type Suggestion } from "@/lib/pipeline/service";
import { suggestionRisk } from "@/lib/pipeline/risk";
import { targetKey } from "@/lib/pipeline/identity";
import { limitSetting } from "@/lib/pipeline/validate";
import type { MergeOutcome } from "@/lib/pipeline/merge";
import type {
  Alone, AnalysisPieces, ObjectionPiece, PieceBase, PricesPiece, QuestionPiece, Quote, RulePiece, Support, WritesPiece,
} from "./setup-map-types";

type Located = { kind: string; title: string; href: string };

/** One waiting suggestion's common part: its id, status New, support, quotes, risk and merge outcome. */
export function pieceBase(s: Pick<Suggestion, "id" | "kind" | "payload" | "evidence">, links: ReadonlyMap<string, Located>, callsInCorpus: number, merge?: MergeOutcome): PieceBase {
  const quotes: Quote[] = s.evidence.map((e) => {
    const l = links.get(`${e.sourceId}|${e.locator}`);
    const kind = (l?.kind ?? "text") as Quote["sourceKind"];
    return {
      sourceId: e.sourceId, sourceTitle: l?.title ?? "", sourceKind: kind, locator: e.locator,
      locatorKind: kind === "call" ? "minute" : "section", quote: e.quote, href: l?.href ?? null,
    };
  });
  // The number of distinct sources in the evidence, so the count always matches the quotes it opens (UX ruling, To Analysis).
  const calls = new Set(quotes.filter((q) => q.sourceKind === "call").map((q) => q.sourceId)).size;
  const docs = new Set(quotes.filter((q) => q.sourceKind !== "call").map((q) => q.sourceId)).size;
  const support: Support = calls ? { unit: "calls", n: calls, of: Math.max(calls, callsInCorpus) } : docs ? { unit: "documents", n: docs } : null;
  const risk = suggestionRisk(s, merge);
  const alone: Alone | undefined = risk === "money_legal" ? "money_or_legal" : risk === "alone" ? (s.kind === "play_card" ? "whole_card" : "replaces_your_text") : undefined;
  return {
    id: targetKey(s.payload), status: "new", support, quotes, suggestionId: s.id,
    seenTwice: !alone && (support?.n ?? 0) >= 2, ...(alone ? { alone } : {}), ...(merge ? { merge } : {}),
  };
}

/** The waiting suggestions as pieces (pure: the reads are done by the caller). */
export function piecesFromSuggestions(
  items: readonly Suggestion[], links: ReadonlyMap<string, Located>, preview: ReadonlyMap<string, MergeOutcome>,
  run: { id: string; finishedAt: string; callsInCorpus: number }, counts: { total: number; calls: number },
): AnalysisPieces {
  const questions: QuestionPiece[] = [];
  const objections: ObjectionPiece[] = [];
  const prices: PricesPiece[] = [];
  const rules: RulePiece[] = [];
  const writes: WritesPiece[] = [];
  let elsewhere = 0;
  for (const s of items) {
    if (s.status !== "suggested") continue;
    const base = pieceBase(s, links, run.callsInCorpus, preview.get(s.id));
    const p = s.payload;
    switch (p.kind) {
      case "field":
        questions.push({ ...base, label: p.label, ask: p.example, purpose: p.stage === "before_quote" ? "quote" : p.stage === "before_order_form" ? "form" : "pitch" });
        break;
      case "discovery_question":
        questions.push({ ...base, label: p.label, ask: p.question, purpose: p.stage === "before_quote" ? "quote" : "pitch" });
        break;
      case "objection":
        objections.push({ ...base, buyerSays: p.objection, answer: p.answer });
        break;
      case "limit": {
        const setting = limitSetting(p);
        if (setting === "discount" || setting === "custom_pricing") prices.push({ ...base, text: p.rule, target: "limit" });
        else rules.push({ ...base, text: p.rule, target: "limit" });
        break;
      }
      case "never":
        rules.push({ ...base, text: p.rule, target: "never" });
        break;
      case "tone":
        writes.push({ ...base, text: p.text, target: "tone" });
        break;
      default:
        elsewhere++;
    }
  }
  return {
    run: { id: run.id, finishedAt: run.finishedAt },
    sources: { total: counts.total, calls: counts.calls, documents: counts.total - counts.calls },
    steps: questions.length ? [{
      stepId: "understand", kind: "understand", ownName: null, share: null, usualPosition: null, runnable: true,
      goal: null, endsWhen: null, questions, says: [],
    }] : [],
    endings: { items: [], clear: null },
    anyTime: { objections, pricesAndOffers: prices, rules, howItWrites: writes },
    elsewhere: { count: elsewhere },
  };
}

/** What the sources say for this account, as pieces; null when no playbook analysis has finished. Read-only. */
export async function analysisPieces(db: Db, accountId: string, slug: string): Promise<AnalysisPieces | null> {
  const { run, items } = await latestSuggestions(db, accountId);
  if (!run) return null;
  const open = items.filter((s) => s.status === "suggested");
  const [links, preview, kinds] = await Promise.all([
    locateEvidence(db, accountId, slug, open.flatMap((s) => s.evidence)),
    mergePreview(db, accountId, open),
    db.select({ kind: sources.kind, n: count() }).from(sources).where(eq(sources.accountId, accountId)).groupBy(sources.kind),
  ]);
  const total = kinds.reduce((n, k) => n + Number(k.n), 0);
  const calls = Number(kinds.find((k) => k.kind === "call")?.n ?? 0);
  const result = runData(run)?.result as PlaybookRunResult | undefined;
  return piecesFromSuggestions(open, links, preview, {
    id: run.id, finishedAt: (run.finishedAt ?? run.createdAt).toISOString(), callsInCorpus: result?.callsInCorpus ?? calls,
  }, { total, calls });
}

/** The approved facts (Knowledge), for the map's link line "Facts the agent may say: Knowledge (N)". */
export async function approvedFactCount(db: Db, accountId: string): Promise<number> {
  const [r] = await db.select({ n: count() }).from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.status, "approved")));
  return Number(r?.n ?? 0);
}
