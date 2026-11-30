/**
 * The analysis stage that proposes company buyers for the Simulation room (lib/practice/company-buyers.ts), from the
 * seller's corpus: its owner-approved instruction, the stage data, one strict output tool and the code that checks
 * and maps the model's output. Pure; unit-tested. NOT wired into the product's analysis run yet (no change to
 * executeAnalysis, no run kind, no UI): the owner first judges the quality with the paid eval
 * (scripts/eval-practice-buyers.ts), which sends this stage exactly as a wired stage would: the pipeline's system
 * prompt and corpus block (lib/pipeline/llm.ts), then this instruction and data after the cache breakpoint, with the
 * tool next to the pipeline's own tools.
 *
 * Bump BUYERS_PROMPT_VERSION on any change to the instruction, the data's shape or the tool.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { PLAY_KEYS, type CatalogItem, type Playbook, type PlayKey, type practiceBuyers } from "@/db/schema";
import { DEFAULT_PLAYS, effectivePlay } from "@/lib/agent/core/plays";
import { cleanEvidence, noEvidenceCheck, type CorpusIndex, type Evidence, type EvidenceCheck } from "@/lib/pipeline/validate";
import { QUOTE_MAX } from "@/lib/pipeline/prompts/system";
import { assignNamesAndLooks } from "./buyer-pool";
import type { LookKey } from "./buyer-look";
import { personaQuestions } from "./personas";
import { PRACTICE_GOOD_OUTCOMES, type PracticeConcern, type PracticeDifficulty, type PracticeGoodOutcome } from "./types";

export const BUYERS_PROMPT_VERSION = "buyers-v1";
export const BUYERS_TOOL = "propose_buyers";

/** The owner-approved instruction (30 Nov 2026). Keep it exactly. */
export const BUYERS_INSTRUCTION = `Task: propose practice buyers for the seller's sales team from the corpus above. Call propose_buyers once.
A practice buyer is a realistic, made-up buyer a salesperson rehearses with. Below this task you get, as JSON: the facts found so far, the playbook (its questions, objections and plays), a summary of the catalog and the buyers the seller already has.
Base the buyers first on the buyers heard in the recorded calls, then on the customers the documents and the website describe.
- Propose 4 to 6 buyers that differ from each other in who they are and in what holds them back. Put the kind of buyer the seller meets most often first. Include one buyer who is ready to buy and one who is hard.
- who: the buyer's role and business in two sentences: the kind of business, its size, who decides. A composite: never a real person or company from the corpus, and no names.
- situation: why they got in touch and how they handle the matter today.
- answers: for each playbook question (by its key), this buyer's true answer, realistic for this kind of business and consistent with the other answers. Leave a question out when the corpus gives no basis for an answer.
- attitude: how they behave in the conversation: how much they volunteer and how fast they want to move.
- concern: what they say, as buyers in the corpus say it; what is really behind it; what would settle it (what worked in the calls, or the seller's approved answer); and when they raise it. Leave it empty for the buyer who is ready to buy.
- good_outcome: order, meeting or follow_up: the best realistic result with this buyer.
- difficulty: easy, medium or hard.
- plays: the plays (by key) a salesperson needs with this buyer.
- heard_in: how many call transcripts show a buyer like this.
- title: the short line a salesperson sees for this buyer, naming what holds them back.
- description: one line telling the salesperson what to do with this buyer.
- Describe behaviour and facts. Never write lines for the buyer to say.
- Leave out a buyer the seller already has with the same meaning. Use only what you can support with evidence from the corpus.
- Evidence must cite the source the words come from: the quote is copied from the section whose source id and locator you give.`;

// ---------------------------------------------------------------------------
// The stage data
// ---------------------------------------------------------------------------

export type BuyersStageData = {
  facts: { topic: string; statement: string; status: string }[];
  questions: { key: string; label: string; hint: string }[];
  objections: { objection: string; answer: string }[];
  plays: { key: PlayKey; title: string; when: string }[];
  /** Plain names and value lines only: never a price. */
  catalog: { name: string; valueLine: string }[];
  existingBuyers: { title: string; who: string }[];
};

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/**
 * The stage data from the account's material: the facts (approved and suggested), the playbook's questions (the
 * ones a buyer answers: personaQuestions), objections and plays (the seller's own card's "when" where it has one),
 * the catalog's active items in plain words (no prices) and the company buyers it already has.
 */
export function buyersStageData(input: {
  facts: readonly { topic: string; statement: string; status: string }[];
  playbook: Playbook;
  catalog: readonly Pick<CatalogItem, "name" | "plainName" | "valueLine" | "active">[];
  existingBuyers: readonly { title: string; who: string }[];
}): BuyersStageData {
  return {
    facts: input.facts.map((f) => ({ topic: clean(f.topic), statement: clean(f.statement), status: f.status })),
    questions: personaQuestions(input.playbook).map((f) => ({ key: f.key, label: clean(f.label), hint: clean(f.hint) })),
    objections: input.playbook.objections.filter((o) => clean(o.objection)).map((o) => ({ objection: clean(o.objection), answer: clean(o.answer) })),
    plays: PLAY_KEYS.map((key) => ({ key, title: DEFAULT_PLAYS[key].title, when: clean(effectivePlay(input.playbook, key).card.when) })),
    catalog: input.catalog.filter((i) => i.active).map((i) => ({ name: clean(i.plainName) || clean(i.name), valueLine: clean(i.valueLine) })).filter((i) => i.name),
    existingBuyers: input.existingBuyers.map((b) => ({ title: clean(b.title), who: clean(b.who) })),
  };
}

/** The instruction plus the stage data, as JSON with a fixed key order (the same data gives the same bytes). */
export function buyersInstruction(data: BuyersStageData): string {
  const json = JSON.stringify({
    facts: data.facts.map((f) => ({ topic: f.topic, statement: f.statement, status: f.status })),
    playbook: {
      questions: data.questions.map((q) => ({ key: q.key, label: q.label, hint: q.hint })),
      objections: data.objections.map((o) => ({ objection: o.objection, answer: o.answer })),
      plays: data.plays.map((p) => ({ key: p.key, title: p.title, when: p.when })),
    },
    catalog: data.catalog.map((c) => ({ name: c.name, value_line: c.valueLine })),
    existing_buyers: data.existingBuyers.map((b) => ({ title: b.title, who: b.who })),
  });
  return `${BUYERS_INSTRUCTION}\n\n<data>\n${json}\n</data>`;
}

// ---------------------------------------------------------------------------
// The output tool
// ---------------------------------------------------------------------------

const str = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, description?: string) => ({
  type: "object", ...(description ? { description } : {}), properties, required: Object.keys(properties), additionalProperties: false,
});
const arr = (items: unknown, description: string) => ({ type: "array", description, items });

/**
 * The stage's one output tool, strict (the pipeline's two tools are not: their grammar is too large; this one is
 * small). Enums and required strings, no nullable or union-typed parameter at all (lib/agent/schema-limits.ts): the
 * ready buyer's concern is four empty strings. List lengths and text lengths are checked in code (parseProposedBuyers).
 */
export const BUYERS_TOOL_DEF: Anthropic.Beta.BetaTool = {
  name: BUYERS_TOOL,
  description: "Records the proposed practice buyers: made-up composites of the buyers in the corpus, each with its hidden sheet and evidence.",
  strict: true,
  input_schema: obj({
    buyers: arr(obj({
      who: str("The buyer's role and business in two sentences: the kind of business, its size, who decides. No names."),
      situation: str("Why they got in touch and how they handle the matter today."),
      answers: arr(obj({ key: str("A playbook question's key, exactly."), answer: str("This buyer's true answer.") }), "This buyer's answers to the playbook's questions."),
      attitude: str("How they behave in the conversation."),
      concern: obj({
        says: str("What they say, as buyers in the corpus say it. Empty for the buyer who is ready to buy."),
        behind: str("What is really behind it. Empty for the ready buyer."),
        settles: str("What would settle it. Empty for the ready buyer."),
        when: str("When they raise it. Empty for the ready buyer."),
      }),
      good_outcome: { type: "string", enum: [...PRACTICE_GOOD_OUTCOMES], description: "The best realistic result with this buyer." },
      difficulty: { type: "string", enum: ["easy", "medium", "hard"] },
      plays: arr({ type: "string", enum: [...PLAY_KEYS] }, "The plays a salesperson needs with this buyer."),
      heard_in: { type: "integer", description: "How many call transcripts show a buyer like this." },
      title: str("The short line a salesperson sees, naming what holds this buyer back."),
      description: str("One line telling the salesperson what to do with this buyer."),
      evidence: arr(obj({
        source_id: str("The source attribute of the <section> tag, exactly."),
        locator: str("The locator attribute of the <section> tag, exactly."),
        quote: str(`Words copied from that section, at most ${QUOTE_MAX} characters.`),
      }), "Where this buyer comes from. At least one entry."),
    }), "4 to 6 buyers, the kind the seller meets most often first."),
  }) as Anthropic.Beta.BetaTool["input_schema"],
};

// ---------------------------------------------------------------------------
// Checking the output
// ---------------------------------------------------------------------------

export const PROPOSED_LIMITS = {
  who: 600, situation: 600, attitude: 600, concern: 400, answer: 300, title: 80, description: 200, plays: 6,
  minBuyers: 2, wantBuyers: 4, maxBuyers: 6,
} as const;

/** A proposal that passed the checks. */
export type ProposedBuyer = {
  who: string; situation: string; answers: Record<string, string>; attitude: string; concern: PracticeConcern | null;
  goodOutcome: PracticeGoodOutcome; difficulty: PracticeDifficulty; plays: PlayKey[]; heardIn: number;
  title: string; description: string; evidence: Evidence[];
};

export type ProposedBuyersResult = {
  ok: boolean;
  buyers: ProposedBuyer[];
  /** Why each dropped proposal was dropped (its position in the model's list, from 0). */
  dropped: { index: number; title: string; reason: string }[];
  /** Everything else the checks changed (unknown keys dropped, the list cut, …). */
  notes: string[];
  evidenceCheck: EvidenceCheck;
  /** When not ok: why. */
  error?: string;
};

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** One line of text, cut to `max` characters at a word where it can. */
function text(v: unknown, max: number): string {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`;
}
/** The prompt adds its own full stops. */
const sentence = (v: unknown, max: number) => text(v, max).replace(/[\s.]+$/u, "");
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Words that name a role, not a person (speaker headings of call sections). */
const NOT_NAMES = new Set(["rep", "buyer", "seller", "sales", "agent", "salesperson", "customer", "client", "prospect", "lead", "owner", "manager", "team", "you", "speaker"]);

/**
 * The privacy check: which of `names` (people or companies of the corpus: call speakers, customer names the seller
 * keeps back) appear in `text`, as whole words, whatever the case. Names shorter than 3 characters and role words are
 * not checked.
 */
export function namesIn(text: string, names: readonly string[]): string[] {
  const hits: string[] = [];
  for (const raw of names) {
    const name = raw.replace(/\s+/g, " ").trim();
    if (name.length < 3 || NOT_NAMES.has(name.toLowerCase())) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu");
    if (re.test(text) && !hits.includes(name)) hits.push(name);
  }
  return hits;
}

/** The speaker names of the corpus's call sections (headings other than "Rep" and "Buyer"): names the privacy check needs. */
export function speakerNames(index: CorpusIndex): string[] {
  const out = new Set<string>();
  for (const s of index.values()) {
    if (s.kind !== "call") continue;
    for (const x of s.sections ?? []) {
      const h = x.heading?.trim();
      if (h && !NOT_NAMES.has(h.toLowerCase())) out.add(h);
    }
  }
  return [...out];
}

const DIFFS: readonly string[] = ["easy", "medium", "hard"];
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(999, Math.round(v)) : 0);
const key = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Reads propose_buyers' input, in code: every proposal needs who, situation, attitude, title and description, valid
 * enums and at least one piece of evidence that is really in the corpus (the pipeline's cleanEvidence: known source
 * and locator, the quote found where it is credited); a concern is complete (what they say, what is behind it, what
 * settles it) or empty; answers only for the playbook's question keys, plays only from `playKeys`; texts cut to their
 * limits; a proposal whose who or situation names a person or company of the corpus (`names`) is dropped, as is a
 * second one with the same title. Up to 6 are kept (the rest cut); fewer than 2 fail; 2 or 3 pass with a note.
 */
export function parseProposedBuyers(
  input: unknown,
  ctx: { fieldKeys: readonly string[]; playKeys: readonly string[]; sources: CorpusIndex; names?: readonly string[] },
): ProposedBuyersResult {
  const fields = new Set(ctx.fieldKeys);
  const plays = new Set(ctx.playKeys.filter((k) => (PLAY_KEYS as readonly string[]).includes(k)));
  const check = noEvidenceCheck();
  const notes: string[] = [];
  const dropped: ProposedBuyersResult["dropped"] = [];
  const buyers: ProposedBuyer[] = [];
  const titles = new Set<string>();
  let unknownAnswers = 0;
  let unknownPlays = 0;
  const raw = list(rec(input).buyers);
  raw.forEach((b, index) => {
    const x = rec(b);
    const title = text(x.title, PROPOSED_LIMITS.title);
    const drop = (reason: string) => dropped.push({ index, title, reason });
    const who = text(x.who, PROPOSED_LIMITS.who);
    const situation = text(x.situation, PROPOSED_LIMITS.situation);
    const attitude = text(x.attitude, PROPOSED_LIMITS.attitude);
    const description = text(x.description, PROPOSED_LIMITS.description);
    const missing = Object.entries({ who, situation, attitude, title, description }).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) return drop(`missing ${missing.join(", ")}`);
    const difficulty = typeof x.difficulty === "string" && DIFFS.includes(x.difficulty) ? (x.difficulty as PracticeDifficulty) : null;
    if (!difficulty) return drop("difficulty is not easy, medium or hard");
    const goodOutcome = typeof x.good_outcome === "string" && (PRACTICE_GOOD_OUTCOMES as readonly string[]).includes(x.good_outcome) ? (x.good_outcome as PracticeGoodOutcome) : null;
    if (!goodOutcome) return drop("good_outcome is not order, meeting or follow_up");
    const c = rec(x.concern);
    const parts = {
      surface: sentence(c.says, PROPOSED_LIMITS.concern), hidden: sentence(c.behind, PROPOSED_LIMITS.concern),
      settles: sentence(c.settles, PROPOSED_LIMITS.concern), when: sentence(c.when, PROPOSED_LIMITS.concern),
    };
    let concern: PracticeConcern | null = null;
    if (parts.surface) {
      if (!parts.hidden || !parts.settles) return drop("concern without what is behind it or what settles it");
      // The prompt starts a sentence with each of these ("{surface}. {when}.").
      concern = { surface: upperFirst(parts.surface), when: upperFirst(parts.when) || "Raise it when it comes up naturally", hidden: parts.hidden, settles: parts.settles };
    } else if (parts.hidden || parts.settles || parts.when) notes.push(`Buyer ${index + 1} ("${title}"): a concern without what they say was left out.`);
    const answers: Record<string, string> = {};
    for (const a of list(x.answers)) {
      const r = rec(a);
      const k = typeof r.key === "string" ? r.key.trim() : "";
      const v = text(r.answer, PROPOSED_LIMITS.answer);
      if (!fields.has(k)) { unknownAnswers++; continue; }
      if (v && !(k in answers)) answers[k] = v;
    }
    const playList: PlayKey[] = [];
    for (const p of list(x.plays)) {
      if (typeof p !== "string" || !plays.has(p)) { unknownPlays++; continue; }
      if (!playList.includes(p as PlayKey)) playList.push(p as PlayKey);
    }
    if (playList.length > PROPOSED_LIMITS.plays) notes.push(`Buyer ${index + 1} ("${title}"): plays cut to ${PROPOSED_LIMITS.plays}.`);
    const evidence = cleanEvidence(x.evidence, ctx.sources, check);
    if (evidence.length === 0) return drop("no evidence found in the corpus");
    const named = namesIn(`${who} ${situation}`, ctx.names ?? []);
    if (named.length) return drop(`names someone from the corpus (${named.join(", ")})`);
    const k = key(title);
    if (titles.has(k)) return drop("same title as an earlier buyer");
    titles.add(k);
    buyers.push({
      who, situation, answers, attitude, concern, goodOutcome, difficulty, plays: playList.slice(0, PROPOSED_LIMITS.plays), heardIn: count(x.heard_in),
      title, description, evidence,
    });
  });
  if (unknownAnswers) notes.push(`${unknownAnswers} answer(s) to keys that are not playbook questions were left out.`);
  if (unknownPlays) notes.push(`${unknownPlays} unknown play key(s) were left out.`);
  if (buyers.length > PROPOSED_LIMITS.maxBuyers) {
    notes.push(`${buyers.length} buyers passed the checks; the first ${PROPOSED_LIMITS.maxBuyers} are kept.`);
    buyers.length = PROPOSED_LIMITS.maxBuyers;
  }
  if (buyers.length < PROPOSED_LIMITS.minBuyers) {
    return { ok: false, buyers, dropped, notes, evidenceCheck: check, error: `Only ${buyers.length} of ${raw.length} proposed buyers passed the checks (at least ${PROPOSED_LIMITS.minBuyers} needed).` };
  }
  if (buyers.length < PROPOSED_LIMITS.wantBuyers) notes.push(`Only ${buyers.length} buyers passed the checks (4 to 6 asked for).`);
  return { ok: true, buyers, dropped, notes, evidenceCheck: check };
}

// ---------------------------------------------------------------------------
// To a company buyer
// ---------------------------------------------------------------------------

/** A practice_buyers row without its account, id, author and times. */
export type PracticeBuyerDraft = Omit<typeof practiceBuyers.$inferInsert, "id" | "accountId" | "createdByUserId" | "createdAt" | "updatedAt">;

/** A checked proposal as a company buyer (origin "analysis"), with the name and look given. */
export function toPracticeBuyer(p: ProposedBuyer, a: { name: string; look: LookKey }): PracticeBuyerDraft {
  return {
    name: a.name, look: a.look, title: p.title, description: p.description, difficulty: p.difficulty,
    sheet: {
      who: p.who, situation: p.situation, answers: p.answers, attitude: p.attitude, concern: p.concern,
      practicalQuestion: null, goodOutcome: p.goodOutcome, plays: p.plays,
    },
    origin: "analysis",
    evidence: p.evidence.map(({ sourceId, locator, quote }) => ({ sourceId, locator, quote })),
    status: "active",
    language: null,
  };
}

/** Every checked proposal as a company buyer, named and given a face from the pool (deterministic by `seed`). */
export function toPracticeBuyers(proposals: readonly ProposedBuyer[], o: { seed: string; taken?: { names?: readonly string[]; looks?: readonly string[] } }): PracticeBuyerDraft[] {
  const assigned = assignNamesAndLooks(proposals.length, o.seed, o.taken);
  return proposals.map((p, i) => toPracticeBuyer(p, assigned[i]));
}
