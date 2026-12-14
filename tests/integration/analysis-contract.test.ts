/**
 * Producer <-> consumer contract of the analysis (docs/analysis-plan.md section 4, T0), pinned on today's truth.
 *
 * Every suggestion kind the analysis can output (lib/pipeline/validate.ts SuggestionPayload) and a fact, every field
 * of each payload, gets a unique marker. The scripted model (ScriptedPipelineLlm) returns them through the REAL
 * pipeline (analyzeSources: parse, guards, storage); every suggestion is then accepted (limits and catalog item texts
 * apply on approval), "Save as agent draft" merges the rest, and the catalog draft is published. Then two REAL test-lab
 * chat turns run on the draft (ScriptedLlm: one in English, one in Hebrew), each calling lookup_knowledge and saving an
 * objection and a price question, so the agent's whole input is captured: the V2 stable prompt, the per-turn context,
 * the conversation history (the opener), the objection card and the price card of the save, and the lookup result.
 *
 * For each field: where its value lands (paths in the draft playbook, the catalog, the price list draft, the facts
 * table; null = dropped) and which part of the agent's input carries it ("no" = never read). CONTRACT pins all of it.
 * KNOWN_LOSSES lists every field that is produced but dropped or never read, with the reason: the set of losses found
 * must equal it exactly, so a fix deletes its line and a new silent loss fails here.
 *
 * KNOWN_LIMIT_MISMATCHES: the same field's limits on the producer side (what the record_playbook tool tells the model,
 * and what validate.ts keeps) and on the consumer side (the playbook editor's save, lib/agent/playbook.ts and
 * lib/agent/play-limits.ts), found by probing the real functions with texts of every length.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { catalogItems, catalogVersions, knowledgeFacts, users } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ScriptedLlm, type LlmRequest } from "@/lib/agent/llm";
import { defaultPlaybook, parsePlaybookRows, parsePlayCard, type PlaybookRowsInput } from "@/lib/agent/playbook";
import { ensureDraftVersion } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { publishDraft } from "@/lib/catalog/service";
import { parseItemEdit } from "@/lib/catalog/rules";
import { startTestLabChat } from "@/lib/chat/start";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { applyLimitToPlaybook } from "@/lib/pipeline/limits";
import { MAX_FIELDS, MAX_NEVER, MAX_OBJECTIONS, mergeSuggestions } from "@/lib/pipeline/merge";
import { FACTS_TOOL, PIPELINE_TOOLS, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import {
  analyzeSources, approveAllSuggestedFacts, decideSuggestion, latestSuggestions, saveSuggestionsToDraft,
} from "@/lib/pipeline/service";
import { parsePlaybookOutput, type CorpusIndex, type SuggestionPayload, type UpdateTarget } from "@/lib/pipeline/validate";
import { entriesOf, listPriceLists } from "@/lib/pricing/price-lists";
import { addNote, listSections } from "@/lib/sources/service";
import { PLAY_FACTS_MAX } from "@/lib/agent/play-limits";
import { MAX_OPENER_TOPICS } from "@/lib/agent/core/opener";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use } from "../helpers/agent-lean";
import { seedCatalog, seedPricing } from "../helpers/pricing";

// ---------------------------------------------------------------------------
// The pinned tables
// ---------------------------------------------------------------------------

/** Where a field's value is read in the chat agent's input. */
type Read = "stable" | "turn" | "history" | "card" | "lookup_knowledge" | "code" | "routing" | "no";
type Row = { lands: string | null; read: Read[] };

/**
 * Today's contract, field by field. `lands`: the stored paths (draft playbook `playbook.`, catalog `catalog.`, price
 * list draft `price_list.`, facts table `knowledge_facts.`), "|"-joined; null = not stored anywhere. `read`: the parts
 * of the agent's input that carry it; "code" = enforced by the tools, not text the model reads; "routing" = decides
 * where the item goes (an enum or a key), not content.
 */
export const CONTRACT: Record<string, Row> = {
  "fact.topic": { lands: "knowledge_facts.topic", read: ["lookup_knowledge"] },
  "fact.statement": { lands: "knowledge_facts.statement", read: ["lookup_knowledge"] },
  "fact.evidence.source": { lands: "knowledge_facts.source_label", read: ["lookup_knowledge"] },
  "fact.evidence.quote": { lands: null, read: ["no"] },

  "goal.text": { lands: "playbook.goal", read: ["stable"] },
  "goal.textHe": { lands: null, read: ["no"] },
  "goal.evidence.source": { lands: null, read: ["no"] },
  "goal.evidence.quote": { lands: null, read: ["no"] },
  "tone.text": { lands: "playbook.tone", read: ["stable"] },
  "tone.textHe": { lands: null, read: ["no"] },
  "tone.evidence.source": { lands: null, read: ["no"] },
  "tone.evidence.quote": { lands: null, read: ["no"] },

  "field.key": { lands: "playbook.fields[].key", read: ["stable"] },
  "field.label": { lands: "playbook.fields[].label", read: ["stable"] },
  "field.labelHe": { lands: null, read: ["no"] },
  "field.stage": { lands: "playbook.fields[].stage", read: ["stable"] },
  "field.example": { lands: "playbook.fields[].example", read: ["stable"] },
  "field.exampleHe": { lands: null, read: ["no"] },
  "field.askedInCalls": { lands: null, read: ["no"] },
  "field.evidence.source": { lands: null, read: ["no"] },
  "field.evidence.quote": { lands: null, read: ["no"] },

  // The field's key is made from the label (fieldKey); a before-quote question is also named in the stage block.
  "discovery_question.label": { lands: "playbook.fields[].key|playbook.fields[].label", read: ["stable", "turn"] },
  "discovery_question.question": { lands: "playbook.fields[].example", read: ["stable"] },
  "discovery_question.questionHe": { lands: null, read: ["no"] },
  "discovery_question.stage": { lands: "playbook.fields[].stage", read: ["stable"] },
  "discovery_question.askedInCalls": { lands: null, read: ["no"] },
  "discovery_question.evidence.source": { lands: null, read: ["no"] },
  "discovery_question.evidence.quote": { lands: null, read: ["no"] },
  // playbook-v8: the item it updates; the merge puts the question in that field's example (in place), nothing stores it.
  "discovery_question.updates": { lands: null, read: ["routing"] },

  "objection.objection": { lands: "playbook.objections[].objection", read: ["stable", "card"] },
  "objection.objectionHe": { lands: null, read: ["no"] },
  "objection.answer": { lands: "playbook.objections[].answer", read: ["stable", "card"] },
  "objection.answerHe": { lands: null, read: ["no"] },
  "objection.outcome": { lands: null, read: ["no"] },
  "objection.evidence.source": { lands: "playbook.objections[].source", read: ["no"] },
  "objection.evidence.quote": { lands: null, read: ["no"] },

  "limit[discount].rule": { lands: null, read: ["no"] },
  "limit[discount].ruleHe": { lands: null, read: ["no"] },
  "limit[discount].maxDiscountPercent": { lands: "playbook.maxDiscountBp", read: ["code"] },
  "limit[discount].setting": { lands: null, read: ["routing"] },
  "limit[discount].evidence.source": { lands: null, read: ["no"] },
  "limit[discount].evidence.quote": { lands: null, read: ["no"] },
  "limit[offer_meeting].rule": { lands: null, read: ["no"] },
  "limit[offer_meeting].ruleHe": { lands: null, read: ["no"] },
  "limit[offer_meeting].when": { lands: "playbook.offerMeetingWhen", read: ["stable"] },
  "limit[offer_meeting].evidence.source": { lands: null, read: ["no"] },
  "limit[offer_meeting].evidence.quote": { lands: null, read: ["no"] },
  "limit[hand_off].rule": { lands: null, read: ["no"] },
  "limit[hand_off].ruleHe": { lands: null, read: ["no"] },
  "limit[hand_off].when": { lands: "playbook.handOffWhen", read: ["stable"] },
  "limit[hand_off].evidence.source": { lands: null, read: ["no"] },
  "limit[hand_off].evidence.quote": { lands: null, read: ["no"] },
  "limit[custom_pricing].rule": { lands: null, read: ["no"] },
  "limit[custom_pricing].ruleHe": { lands: null, read: ["no"] },
  "limit[custom_pricing].sku": { lands: null, read: ["routing"] },
  "limit[custom_pricing].qty": { lands: "price_list.customPricingFromQty", read: ["code"] },
  "limit[custom_pricing].evidence.source": { lands: null, read: ["no"] },
  "limit[custom_pricing].evidence.quote": { lands: null, read: ["no"] },
  "limit[exception].rule": { lands: "playbook.exceptions[].text", read: ["stable"] },
  "limit[exception].ruleHe": { lands: null, read: ["no"] },
  "limit[exception].evidence.source": { lands: null, read: ["no"] },
  "limit[exception].evidence.quote": { lands: "playbook.exceptions[].evidence.quote", read: ["no"] },

  "never.rule": { lands: "playbook.neverDo[]", read: ["stable"] },
  "never.ruleHe": { lands: null, read: ["no"] },
  "never.evidence.source": { lands: null, read: ["no"] },
  "never.evidence.quote": { lands: null, read: ["no"] },
  "never.updates": { lands: null, read: ["routing"] },

  "opener.topics[].en": { lands: "playbook.opener.topics[].en", read: ["turn"] },
  "opener.topics[].he": { lands: "playbook.opener.topics[].he", read: ["turn"] },
  "opener.openingQuestion": { lands: "playbook.opener.question.en", read: ["turn"] },
  "opener.openingQuestionHe": { lands: "playbook.opener.question.he", read: ["turn"] },
  "opener.evidence.source": { lands: null, read: ["no"] },
  "opener.evidence.quote": { lands: null, read: ["no"] },

  "play_content[sale].content": { lands: "playbook.plays.value.facts[].text", read: ["stable"] },
  "play_content[sale].evidence.source": { lands: "playbook.plays.value.facts[].source", read: ["no"] },
  "play_content[sale].evidence.quote": { lands: null, read: ["no"] },
  "play_content[sale].updates": { lands: null, read: ["routing"] },
  "play_content[price_early].content": { lands: "playbook.plays.price_early.facts[].text", read: ["card"] },
  "play_content[price_early].evidence.source": { lands: "playbook.plays.price_early.facts[].source", read: ["no"] },
  "play_content[price_early].evidence.quote": { lands: null, read: ["no"] },
  "play_content[objection].content": { lands: "playbook.plays.too_expensive.facts[].text", read: ["card"] },
  "play_content[objection].evidence.source": { lands: "playbook.plays.too_expensive.facts[].source", read: ["no"] },
  "play_content[objection].evidence.quote": { lands: null, read: ["no"] },
  "play_content[safety].content": { lands: "playbook.plays.no_answer.facts[].text", read: ["stable"] },
  "play_content[safety].evidence.source": { lands: "playbook.plays.no_answer.facts[].source", read: ["no"] },
  "play_content[safety].evidence.quote": { lands: null, read: ["no"] },

  "play_card[sale].when": { lands: "playbook.plays.fit.own.when", read: ["turn"] },
  "play_card[sale].do": { lands: "playbook.plays.fit.own.do[]", read: ["turn"] },
  "play_card[sale].example": { lands: "playbook.plays.fit.own.example", read: ["turn"] },
  "play_card[sale].notThis": { lands: "playbook.plays.fit.own.notThis", read: ["turn"] },
  "play_card[sale].evidence.source": { lands: null, read: ["no"] },
  "play_card[sale].evidence.quote": { lands: null, read: ["no"] },
  "play_card[price_early].when": { lands: "playbook.plays.price_early.own.when", read: ["card"] },
  "play_card[price_early].do": { lands: "playbook.plays.price_early.own.do[]", read: ["card"] },
  "play_card[price_early].example": { lands: "playbook.plays.price_early.own.example", read: ["card"] },
  "play_card[price_early].notThis": { lands: "playbook.plays.price_early.own.notThis", read: ["card"] },
  "play_card[price_early].evidence.source": { lands: null, read: ["no"] },
  "play_card[price_early].evidence.quote": { lands: null, read: ["no"] },
  "play_card[objection].when": { lands: "playbook.plays.too_expensive.own.when", read: ["card"] },
  "play_card[objection].do": { lands: "playbook.plays.too_expensive.own.do[]", read: ["card"] },
  "play_card[objection].example": { lands: "playbook.plays.too_expensive.own.example", read: ["card"] },
  "play_card[objection].notThis": { lands: "playbook.plays.too_expensive.own.notThis", read: ["card"] },
  "play_card[objection].evidence.source": { lands: null, read: ["no"] },
  "play_card[objection].evidence.quote": { lands: null, read: ["no"] },
  "play_card[safety].when": { lands: "playbook.plays.handoff.own.when", read: ["stable"] },
  "play_card[safety].do": { lands: "playbook.plays.handoff.own.do[]", read: ["stable"] },
  "play_card[safety].example": { lands: "playbook.plays.handoff.own.example", read: ["stable"] },
  "play_card[safety].notThis": { lands: "playbook.plays.handoff.own.notThis", read: ["stable"] },
  "play_card[safety].evidence.source": { lands: null, read: ["no"] },
  "play_card[safety].evidence.quote": { lands: null, read: ["no"] },

  "catalog_item.sku": { lands: null, read: ["routing"] },
  "catalog_item.plainName": { lands: "catalog.plainName", read: ["turn"] },
  "catalog_item.valueLine": { lands: "catalog.valueLine", read: ["turn"] },
  "catalog_item.evidence.source": { lands: null, read: ["no"] },
  "catalog_item.evidence.quote": { lands: null, read: ["no"] },
};

/** Every field the analysis produces that is dropped or never read by the chat agent today, and why. */
export const KNOWN_LOSSES: Record<string, string> = {
  "fact.evidence.quote": "A fact keeps one source label and locator; the quote is not stored (gap B7).",
  "goal.textHe": "Hebrew text dropped at merge (merge.ts keeps `text` only; gap B1).",
  "goal.evidence.source": "Playbook items keep no origin except objections and play facts (gap B7/C6).",
  "goal.evidence.quote": "Evidence quotes of playbook items are not stored past the suggestion (gap B7).",
  "tone.textHe": "Hebrew text dropped at merge (gap B1).",
  "tone.evidence.source": "No origin kept on the tone (gap B7/C6).",
  "tone.evidence.quote": "Evidence quote not kept (gap B7).",
  "field.labelHe": "Hebrew label dropped at merge (gap B1).",
  "field.exampleHe": "Hebrew question dropped at merge (gap B1).",
  "field.askedInCalls": "The count is shown in review only; a playbook field has no place for it (gap B5).",
  "field.evidence.source": "No origin kept on a field (gap B7/C6).",
  "field.evidence.quote": "Evidence quote not kept (gap B7).",
  "discovery_question.questionHe": "Hebrew question dropped at merge (gap B1).",
  "discovery_question.askedInCalls": "The count is shown in review only (gap B5).",
  "discovery_question.evidence.source": "No origin kept (gap B7/C6).",
  "discovery_question.evidence.quote": "Evidence quote not kept (gap B7).",
  "objection.objectionHe": "Hebrew objection dropped at merge (gap B1).",
  "objection.answerHe": "Hebrew answer dropped at merge (gap B1).",
  "objection.outcome": "What followed the answer is dropped at merge (gap A3).",
  "objection.evidence.source": "Stored as the objection's `source` label, but neither the stable prompt nor the card shows it (gap B7).",
  "objection.evidence.quote": "Evidence quote not kept (gap B7).",
  "limit[discount].rule": "Only the percentage is applied: conditions in the rule's words (e.g. 'yearly plans only', 'first year') are lost and the cap applies to every deal.",
  "limit[discount].ruleHe": "Hebrew text dropped (gap B1).",
  "limit[discount].evidence.source": "An applied setting keeps no origin (gap C6).",
  "limit[discount].evidence.quote": "An applied setting keeps no origin (gap C6).",
  "limit[offer_meeting].rule": "Only the condition (`when`) is applied; the rule text is not kept.",
  "limit[offer_meeting].ruleHe": "Hebrew text dropped (gap B1).",
  "limit[offer_meeting].evidence.source": "An applied setting keeps no origin (gap C6).",
  "limit[offer_meeting].evidence.quote": "An applied setting keeps no origin (gap C6).",
  "limit[hand_off].rule": "Only the condition (`when`) is applied; the rule text is not kept.",
  "limit[hand_off].ruleHe": "Hebrew text dropped (gap B1).",
  "limit[hand_off].evidence.source": "An applied setting keeps no origin (gap C6).",
  "limit[hand_off].evidence.quote": "An applied setting keeps no origin (gap C6).",
  "limit[custom_pricing].rule": "Only the quantity is applied to the price list draft; the rule text is not kept.",
  "limit[custom_pricing].ruleHe": "Hebrew text dropped (gap B1).",
  "limit[custom_pricing].evidence.source": "An applied price-list setting keeps no origin (gap C6).",
  "limit[custom_pricing].evidence.quote": "An applied price-list setting keeps no origin (gap C6).",
  "limit[exception].ruleHe": "Hebrew text dropped (gap B1).",
  "limit[exception].evidence.source": "The exception keeps source id and locator, not the source's name; the agent sees neither.",
  "limit[exception].evidence.quote": "Stored on the exception (`evidence.quote`), never shown to the agent.",
  "never.ruleHe": "Hebrew text dropped at merge (gap B1).",
  "never.evidence.source": "No origin kept on a never-do rule (gap B7/C6).",
  "never.evidence.quote": "Evidence quote not kept (gap B7).",
  "opener.evidence.source": "No origin kept on the opener (gap B7/C6).",
  "opener.evidence.quote": "Evidence quote not kept (gap B7).",
  "play_content[sale].evidence.source": "A play fact's `source` is stored but the prompt shows the fact text only (gap B7).",
  "play_content[sale].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_content[price_early].evidence.source": "Stored, never shown (gap B7).",
  "play_content[price_early].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_content[objection].evidence.source": "Stored, but the card's seller_facts carry the text only (gap B7).",
  "play_content[objection].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_content[safety].evidence.source": "Stored, never shown (gap B7).",
  "play_content[safety].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_card[sale].evidence.source": "An own card keeps no origin (gap B7/C6).",
  "play_card[sale].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_card[price_early].evidence.source": "An own card keeps no origin (gap B7/C6).",
  "play_card[price_early].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_card[objection].evidence.source": "An own card keeps no origin (gap B7/C6).",
  "play_card[objection].evidence.quote": "Evidence quote not kept (gap B7).",
  "play_card[safety].evidence.source": "An own card keeps no origin (gap B7/C6).",
  "play_card[safety].evidence.quote": "Evidence quote not kept (gap B7).",
  "catalog_item.evidence.source": "Item texts keep no origin (gap B7/C6).",
  "catalog_item.evidence.quote": "Evidence quote not kept (gap B7).",
};

/**
 * Producer vs consumer limits of the same field that differ. `tool`: what the record_playbook tool's description tells
 * the model ("at most N"; null: no number given). `parse`: the longest text validate.ts keeps whole (and what it does
 * past it). `save`: the longest the save / the playbook editor accepts.
 */
export const KNOWN_LIMIT_MISMATCHES: Record<string, string> = {
  "play_card.when": "The tool asks for at most 200 characters; validate and the save take 300.",
  "play_card.moves": "The tool asks for 2 to 5 moves; validate and the save take 2 to 7.",
  "play_card.move": "The tool asks for at most 200 characters a move; validate and the save take 300.",
  "play_card.example": "The tool asks for at most 300 characters; validate and the save take 500.",
  "limit.when": "validate cuts a meeting or hand-over condition at 300; the playbook's offerMeetingWhen / handOffWhen hold 500 (the condition is added to what is there).",
  "field.key": "validate accepts a key with a leading underscore (reserved: hidden from the agent's field list); the editor gives such a row a new key.",
};

// ---------------------------------------------------------------------------
// Markers and the scripted analysis
// ---------------------------------------------------------------------------

/** The sources: one note per item, so each item's evidence (its quote and its source's name) has its own marker. */
const SOURCES = [
  "fact", "goal", "tone", "field", "discovery_question", "objection",
  "limit_discount", "limit_offer_meeting", "limit_hand_off", "limit_custom_pricing", "limit_exception", "never", "opener",
  "play_content_sale", "play_content_price_early", "play_content_objection", "play_content_safety",
  "play_card_sale", "play_card_price_early", "play_card_objection", "play_card_safety", "catalog_item",
] as const;
type SourceName = (typeof SOURCES)[number];
const tag = (s: string) => `zq${s.replace(/[^a-z]/gi, "").toLowerCase()}`;
/** The title (source label) and the evidence quote of each source. */
const SRC_TITLE = (s: SourceName) => `zs${tag(s).slice(2)}src`;
const SRC_QUOTE = (s: SourceName) => `zv${tag(s).slice(2)}quote is the evidence`;
/** Hebrew markers for the *_he fields (a Hebrew word each). */
const HE = {
  goal: "סמןמטרה", tone: "סמןטון", fieldLabel: "סמןתווית", fieldExample: "סמןדוגמה", dq: "סמןגילוי", objection: "סמןהתנגדות", answer: "סמןתשובה",
  never: "סמןאיסור", topic: "סמןנושא", question: "סמןשאלה",
  limit: { discount: "סמןהנחה", offer_meeting: "סמןפגישה", hand_off: "סמןהעברה", custom_pricing: "סמןכמות", exception: "סמןחריג" },
};
const SKU = "BK-1";

/** The field under test -> its marker (the value the scripted model writes; found by substring). */
const MARKERS: Record<string, string> = {
  "fact.topic": "zqfacttopic", "fact.statement": "zqfactstatement",
  "goal.text": "zqgoaltext", "goal.textHe": HE.goal,
  "tone.text": "zqtonetext", "tone.textHe": HE.tone,
  "field.key": "zqfieldkey", "field.label": "zqfieldlabel", "field.labelHe": HE.fieldLabel, "field.example": "zqfieldexample", "field.exampleHe": HE.fieldExample,
  "discovery_question.label": "zqdqlabel", "discovery_question.question": "zqdqquestion", "discovery_question.questionHe": HE.dq,
  "objection.objection": "zqobjectiontext expensive", "objection.objectionHe": HE.objection, "objection.answer": "zqobjectionanswer", "objection.answerHe": HE.answer, "objection.outcome": "zqobjectionoutcome",
  "never.rule": "zqneverrule", "never.ruleHe": HE.never,
  "opener.topics[].en": "zqopenertopic", "opener.topics[].he": HE.topic, "opener.openingQuestion": "zqopenerquestion", "opener.openingQuestionHe": HE.question,
  "catalog_item.plainName": "zqplainname", "catalog_item.valueLine": "zqvalueline",
};
const LIMITS = ["discount", "offer_meeting", "hand_off", "custom_pricing", "exception"] as const;
for (const l of LIMITS) {
  MARKERS[`limit[${l}].rule`] = `zqlimit${l.replace("_", "")}rule`;
  MARKERS[`limit[${l}].ruleHe`] = HE.limit[l];
  if (l === "offer_meeting" || l === "hand_off") MARKERS[`limit[${l}].when`] = `zqlimit${l.replace("_", "")}when`;
}
const PLAY_CLASS = { sale: { content: "value", card: "fit" }, price_early: { content: "price_early", card: "price_early" }, objection: { content: "too_expensive", card: "too_expensive" }, safety: { content: "no_answer", card: "handoff" } } as const;
for (const c of Object.keys(PLAY_CLASS) as (keyof typeof PLAY_CLASS)[]) {
  MARKERS[`play_content[${c}].content`] = `zqplaycontent${c.replace("_", "")}`;
  for (const part of ["when", "do", "example", "notThis"]) MARKERS[`play_card[${c}].${part}`] = `zqplaycard${c.replace("_", "")}${part.toLowerCase()}`;
}
/** Evidence markers: each item's source title and quote. */
const EVIDENCE_OF: Record<string, SourceName> = {
  fact: "fact", goal: "goal", tone: "tone", field: "field", discovery_question: "discovery_question", objection: "objection",
  "limit[discount]": "limit_discount", "limit[offer_meeting]": "limit_offer_meeting", "limit[hand_off]": "limit_hand_off",
  "limit[custom_pricing]": "limit_custom_pricing", "limit[exception]": "limit_exception", never: "never", opener: "opener",
  "play_content[sale]": "play_content_sale", "play_content[price_early]": "play_content_price_early", "play_content[objection]": "play_content_objection", "play_content[safety]": "play_content_safety",
  "play_card[sale]": "play_card_sale", "play_card[price_early]": "play_card_price_early", "play_card[objection]": "play_card_objection", "play_card[safety]": "play_card_safety",
  catalog_item: "catalog_item",
};
for (const [item, src] of Object.entries(EVIDENCE_OF)) {
  MARKERS[`${item}.evidence.source`] = SRC_TITLE(src);
  MARKERS[`${item}.evidence.quote`] = `zv${tag(src).slice(2)}quote`;
}

// ---------------------------------------------------------------------------
// Setup: the real pipeline, accept everything, save, publish, two chat turns
// ---------------------------------------------------------------------------

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let actor: Actor;
let acc: string;
const ids = {} as Record<SourceName, string>;
let stored: { playbook: unknown; catalog: unknown; priceList: unknown; facts: unknown };
let agent: Record<Exclude<Read, "code" | "routing" | "no">, string>;
let parsedCounts: { kinds: string[] };

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-contract", email: "contract@x.test", firstName: "C", role: "super_admin" }).returning();
  actor = { userId: me.id, actingAs: false };
  const p = parseCreateAccount({ tradeName: "Contractco", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "contract-owner@x.test" });
  if (!p.ok) throw new Error(JSON.stringify(p.errors));
  acc = (await createAccount(db, actor, p.value)).account.id;
  await seedCatalog(db, acc, [{ sku: SKU, name: "Booking calendar", unit: "item" }]);
  await seedPricing(db, acc, [{ sku: SKU, oneTime: 10_000 }], { userId: me.id });
  for (const s of SOURCES) ids[s] = (await addNote(db, actor, acc, { title: SRC_TITLE(s), body: `${SRC_QUOTE(s)}.` })).id;
  const loc = async (s: SourceName) => (await listSections(db, acc, ids[s]))[0].locator;
  const ev = async (s: SourceName) => [{ source_id: ids[s], locator: await loc(s), quote: SRC_QUOTE(s) }];
  const M = MARKERS;

  const factsReply = {
    facts: [{ topic: M["fact.topic"], statement: `${M["fact.statement"]} holds.`, language: "en", customer_specific: false, known_fact_id: "", evidence: await ev("fact") }],
    contradictions: [], gaps: [], source_about: [], customer_specific: [],
  };
  const limit = async (l: (typeof LIMITS)[number]) => ({
    rule: M[`limit[${l}].rule`], rule_he: M[`limit[${l}].ruleHe`],
    setting: { discount: "discount_cap", offer_meeting: "offer_meeting", hand_off: "hand_off", custom_pricing: "custom_pricing_quantity", exception: "other" }[l],
    max_discount_percent: l === "discount" ? 7 : 0, sku: l === "custom_pricing" ? SKU : "", quantity: l === "custom_pricing" ? 25 : 0,
    condition: M[`limit[${l}].when`] ?? "", evidence: await ev(`limit_${l}`),
  });
  const card = async (c: keyof typeof PLAY_CLASS) => ({
    play: PLAY_CLASS[c].card, when: M[`play_card[${c}].when`], moves: [`${M[`play_card[${c}].do`]} one`, `${M[`play_card[${c}].do`]} two`],
    example: M[`play_card[${c}].example`], not_this: M[`play_card[${c}].notThis`], evidence: await ev(`play_card_${c}`),
  });
  const playbookReply = {
    goal: { text: M["goal.text"], text_he: M["goal.textHe"], evidence: await ev("goal") },
    tone: { text: M["tone.text"], text_he: M["tone.textHe"], evidence: await ev("tone") },
    fields: [{ key: M["field.key"], label: M["field.label"], label_he: M["field.labelHe"], stage: "before_order_form", example_question: M["field.example"], example_question_he: M["field.exampleHe"], asked_in_calls: 7, evidence: await ev("field") }],
    discovery_questions: [{ label: M["discovery_question.label"], question: M["discovery_question.question"], question_he: M["discovery_question.questionHe"], role: "before_quote", asked_in_calls: 5, evidence: await ev("discovery_question") }],
    objections: [{ objection: M["objection.objection"], objection_he: M["objection.objectionHe"], answer: M["objection.answer"], answer_he: M["objection.answerHe"], outcome: M["objection.outcome"], evidence: await ev("objection") }],
    limits: await Promise.all(LIMITS.map(limit)),
    never: [{ rule: M["never.rule"], rule_he: M["never.ruleHe"], evidence: await ev("never") }],
    opener: {
      leads_ask_about: M["opener.topics[].en"], topics: [{ text: M["opener.topics[].en"], text_he: M["opener.topics[].he"] }],
      opening_question: M["opener.openingQuestion"], opening_question_he: M["opener.openingQuestionHe"], evidence: await ev("opener"),
    },
    play_content: await Promise.all((Object.keys(PLAY_CLASS) as (keyof typeof PLAY_CLASS)[]).map(async (c) => ({ play: PLAY_CLASS[c].content, content: M[`play_content[${c}].content`], evidence: await ev(`play_content_${c}`) }))),
    play_cards: await Promise.all((Object.keys(PLAY_CLASS) as (keyof typeof PLAY_CLASS)[]).map(card)),
    catalog_items: [{ sku: SKU, plain_name: M["catalog_item.plainName"], value_line: M["catalog_item.valueLine"], evidence: await ev("catalog_item") }],
  };
  const llm = new ScriptedPipelineLlm([() => ({ tool: { name: FACTS_TOOL, input: factsReply } }), () => ({ tool: { name: PLAYBOOK_TOOL, input: playbookReply } })]);
  const r = await analyzeSources(db, llm, acc, { store: null });
  if (r.failed) throw new Error(r.failed);

  // Accept everything (limits and item texts apply now), approve the fact, save the draft, publish the catalog draft.
  await approveAllSuggestedFacts(db, acc);
  const { items } = await latestSuggestions(db, acc);
  parsedCounts = { kinds: items.map((s) => s.payload.kind === "limit" ? `limit[${s.payload.setting}]` : s.payload.kind === "play_content" || s.payload.kind === "play_card" ? `${s.payload.kind}:${s.payload.play}` : s.kind).sort() };
  for (const s of items) await decideSuggestion(db, actor, acc, s.id, "accepted");
  await saveSuggestionsToDraft(db, actor, acc);
  await publishDraft(db, actor, acc);

  // What is stored.
  const draft = await ensureDraftVersion(db, acc);
  const [published] = await db.select({ id: catalogVersions.id }).from(catalogVersions).where(and(eq(catalogVersions.accountId, acc), eq(catalogVersions.status, "published")));
  const catalog = await db.select({ plainName: catalogItems.plainName, valueLine: catalogItems.valueLine }).from(catalogItems).where(and(eq(catalogItems.accountId, acc), eq(catalogItems.catalogVersionId, published.id)));
  const lists = await listPriceLists(db, acc);
  const listId = lists[0].draft?.id ?? lists[0].shown.id;
  const priceList = (await entriesOf(db, acc, listId)).map((e) => ({ customPricingFromQty: e.customPricingFromQty }));
  const facts = await db.select({ topic: knowledgeFacts.topic, statement: knowledgeFacts.statement, source_label: knowledgeFacts.sourceLabel, source_locator: knowledgeFacts.sourceLocator }).from(knowledgeFacts).where(eq(knowledgeFacts.accountId, acc));
  stored = { playbook: draft.playbook, catalog: catalog[0], priceList: priceList[0], facts: facts[0] };

  // Two real test-lab turns on the draft (English and Hebrew), each with a lookup and a save of an objection and a price question.
  const requests: LlmRequest[] = [];
  for (const [language, buyer] of [["en", "Honestly it is expensive for us."], ["he", "זה יקר לנו."]] as const) {
    const c = (await startTestLabChat(db, acc, me.id, { language }))!;
    const llmChat = new ScriptedLlm([
      () => ({ content: [
        use(`ct-${language}-1`, "lookup_knowledge", { query: M["fact.statement"] }),
        use(`ct-${language}-2`, "update_deal_state", deal(true, { objection: { play: "too_expensive", buyer_words: "expensive", step: 1, attempt: false, status: "open" }, price_asked: true })),
      ] }),
      () => ({ content: [say(language === "en" ? "I understand. Is it more than you planned?" : "מבין. זה יותר ממה שתכננתם?")] }),
    ]);
    const res = await runBuyerTurn(db, llmChat, { accountId: acc, conversationId: c.conversationId, text: buyer, trigger: "test lab" });
    if (res.status !== "replied") throw new Error(`chat turn: ${res.status}`);
    requests.push(...llmChat.requests);
  }
  agent = agentParts(requests);
});
afterAll(async () => t.close());

/** The agent's input by part: stable prompt, per-turn context, history (the opener), the cards (objection, price) and the lookup result. */
function agentParts(requests: LlmRequest[]) {
  const out = { stable: "", turn: "", history: "", card: "", lookup_knowledge: "" };
  for (const req of requests) {
    out.stable += req.system[0];
    out.turn += req.system[1];
    const names = new Map<string, string>();
    for (const m of req.messages) {
      if (!Array.isArray(m.content)) { out.history += String(m.content); continue; }
      for (const b of m.content as { type: string; id?: string; name?: string; tool_use_id?: string; content?: unknown; text?: string }[]) {
        if (b.type === "tool_use" && b.id && b.name) names.set(b.id, b.name);
        if (b.type === "text" && b.text) {
          // The per-turn block goes as a text block after the history (llm.ts withTurnContext): it is system[1] again.
          if (!b.text.includes(req.system[1])) out.history += b.text;
        }
        if (b.type === "tool_result" && typeof b.content === "string") {
          const name = names.get(b.tool_use_id ?? "") ?? "";
          const r = JSON.parse(b.content) as Record<string, unknown>;
          if (name === "lookup_knowledge") out.lookup_knowledge += b.content;
          if (name === "update_deal_state" && r.objection_card) out.card += JSON.stringify(r.objection_card);
          if (name === "update_deal_state" && r.price_card) out.card += JSON.stringify(r.price_card);
        }
      }
    }
  }
  return out;
}

/** Every path in `v` whose string value holds `marker` ("[]" for any index). */
function pathsOf(v: unknown, marker: string, at: string, out: string[] = []): string[] {
  if (typeof v === "string") { if (v.toLowerCase().includes(marker.toLowerCase())) out.push(at); }
  else if (Array.isArray(v)) v.forEach((x) => pathsOf(x, marker, `${at}[]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) pathsOf(x, marker, `${at}.${k}`, out);
  return out;
}

/** Where a marker landed and which parts of the agent's input carry it. */
function observe(marker: string): Row {
  const lands = [
    ...pathsOf(stored.facts, marker, "knowledge_facts"), ...pathsOf(stored.playbook, marker, "playbook"),
    ...pathsOf(stored.catalog, marker, "catalog"), ...pathsOf(stored.priceList, marker, "price_list"),
  ];
  // Case ignored: a condition is added to a setting with its first letter capitalised (limits.ts addCondition).
  const read = (Object.keys(agent) as (keyof typeof agent)[]).filter((k) => agent[k].toLowerCase().includes(marker.toLowerCase()));
  return { lands: lands.length ? [...new Set(lands)].join("|") : null, read: read.length ? read : ["no"] };
}

/** The fields that are not texts: probed one by one. */
function observeNonText(): Record<string, Row> {
  const pb = stored.playbook as ReturnType<typeof defaultPlaybook>;
  const field = pb.fields.find((f) => f.key === MARKERS["field.key"]);
  const dq = pb.fields.find((f) => f.label === MARKERS["discovery_question.label"]);
  const line = (key: string) => agent.stable.split("\n").find((l) => l.startsWith(`- ${key}:`)) ?? "";
  return {
    "field.stage": { lands: field?.stage === "before_order_form" ? "playbook.fields[].stage" : null, read: line(MARKERS["field.key"]).includes("(filled in the order form)") ? ["stable"] : ["no"] },
    "field.askedInCalls": { lands: field && "askedInCalls" in field ? "playbook.fields[].askedInCalls" : null, read: ["no"] },
    "discovery_question.stage": { lands: dq?.stage === "before_quote" ? "playbook.fields[].stage" : null, read: dq && line(dq.key).includes("(needed for the quote)") ? ["stable"] : ["no"] },
    "discovery_question.askedInCalls": { lands: dq && "askedInCalls" in dq ? "playbook.fields[].askedInCalls" : null, read: ["no"] },
    // Enforced by check_offer (the agent offers no discount beyond it); the stable prompt does not state it.
    "limit[discount].maxDiscountPercent": { lands: pb.maxDiscountBp === 700 ? "playbook.maxDiscountBp" : null, read: agent.stable.includes("7%") ? ["stable"] : ["code"] },
    "limit[discount].setting": { lands: null, read: ["routing"] },
    "limit[custom_pricing].sku": { lands: null, read: ["routing"] },
    "limit[custom_pricing].qty": { lands: (stored.priceList as { customPricingFromQty: number | null }).customPricingFromQty === 25 ? "price_list.customPricingFromQty" : null, read: ["code"] },
    "catalog_item.sku": { lands: null, read: ["routing"] },
    "never.updates": probeUpdates(pb, (p) => p.neverDo.push(OLD), { kind: "never", rule: NEW, ruleHe: "", updates: OLD }, (p, x) => p.neverDo.indexOf(x)),
    "discovery_question.updates": probeUpdates(pb, (p) => p.fields.push({ key: "zq_old", label: "Old", stage: "optional", example: OLD }),
      { kind: "discovery_question", label: "New", question: NEW, questionHe: "", askedInCalls: 0, updates: OLD }, (p, x) => p.fields.findIndex((f) => f.example === x)),
    "play_content[sale].updates": probeUpdates(pb, (p) => { p.plays = { ...p.plays, value: { facts: [{ text: OLD }, ...(p.plays?.value?.facts ?? [])] } }; },
      { kind: "play_content", play: "value", content: NEW, updates: OLD }, (p, x) => (p.plays?.value?.facts ?? []).findIndex((f) => f.text === x)),
  };
}

const OLD = "zqupdatedold";
const NEW = "zqupdatednew";
type Pb = ReturnType<typeof defaultPlaybook>;

/**
 * An `updates` field (playbook-v8), probed with the real merge on the stored draft plus the item it names: it is never
 * stored (lands null unless its text or the key is found after the merge), and it decides where the new text goes
 * ("routing": the new text took the old item's place).
 */
function probeUpdates(pb: Pb, add: (p: Pb) => void, payload: SuggestionPayload, at: (p: Pb, text: string) => number): Row {
  const before = structuredClone(pb);
  add(before);
  const merged = mergeSuggestions(before, [{ payload }]);
  const stored = at(merged, OLD) >= 0 || JSON.stringify(merged).includes('"updates"');
  return { lands: stored ? "playbook" : null, read: at(before, OLD) >= 0 && at(merged, NEW) === at(before, OLD) ? ["routing"] : ["no"] };
}

function observed(): Record<string, Row> {
  const out: Record<string, Row> = {};
  for (const [field, marker] of Object.entries(MARKERS)) out[field] = observe(marker);
  Object.assign(out, observeNonText());
  return Object.fromEntries(Object.keys(CONTRACT).map((k) => [k, out[k]]).concat(Object.keys(out).filter((k) => !(k in CONTRACT)).map((k) => [k, out[k]])));
}

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

describe("analysis contract: producer -> stored -> read by the chat agent", () => {
  it("every kind of output went through the real pipeline and was accepted", () => {
    expect(parsedCounts.kinds).toEqual([
      "catalog_item", "discovery_question", "field", "goal",
      "limit[custom_pricing]", "limit[discount]", "limit[exception]", "limit[hand_off]", "limit[offer_meeting]",
      "never", "objection", "opener",
      "play_card:fit", "play_card:handoff", "play_card:price_early", "play_card:too_expensive",
      "play_content:no_answer", "play_content:price_early", "play_content:too_expensive", "play_content:value",
      "tone",
    ]);
  });

  it("covers every field of every payload kind (SuggestionPayload)", () => {
    // The payload keys each kind's validator writes (a new key must get a contract row).
    const covered = new Set(Object.keys(CONTRACT).map((k) => k.replace(/\[[^\]]*\]/g, "").replace(/\.evidence\..*$/, ".evidence").replace(/\.topics\.(en|he)$/, ".topics")));
    expect(covered.has("opener.topics")).toBe(true);
    const index: CorpusIndex = new Map([["s", { kind: "text", title: "t", locators: new Set(["note"]), sections: [{ locator: "note", text: "q" }] }]]);
    const e = [{ source_id: "s", locator: "note", quote: "q" }];
    const raw = {
      goal: { text: "g", text_he: "", evidence: e }, tone: { text: "t", text_he: "", evidence: e },
      fields: [{ key: "k", label: "l", label_he: "", stage: "helpful", example_question: "x", example_question_he: "", asked_in_calls: 1, evidence: e }],
      discovery_questions: [{ label: "l", question: "q", question_he: "", role: "helpful", asked_in_calls: 1, updates: "old question", evidence: e }],
      objections: [{ objection: "o", objection_he: "", answer: "a", answer_he: "", outcome: "", evidence: e }],
      limits: [{ rule: "r", rule_he: "", setting: "custom_pricing_quantity", max_discount_percent: 0, sku: SKU, quantity: 3, condition: "", evidence: e }],
      never: [{ rule: "n", rule_he: "", updates: "old rule", evidence: e }],
      opener: { leads_ask_about: "a topic", topics: [{ text: "a topic", text_he: "נושא" }], opening_question: "How?", opening_question_he: "איך?", evidence: e },
      play_content: [{ play: "value", content: "c", updates: "old fact", evidence: e }],
      play_cards: [{ play: "fit", when: "w", moves: ["m1", "m2"], example: "x", not_this: "y", evidence: e }],
      catalog_items: [{ sku: SKU, plain_name: "p", value_line: "v", evidence: e }],
    };
    // `updates` is kept only when it names an item that exists (playbook-v8): these do.
    const updatable: UpdateTarget[] = [
      { kind: "never", texts: ["old rule"], target: "old rule" }, { kind: "discovery_question", texts: ["old question"], target: "old question" },
      { kind: "play_content", play: "value", texts: ["old fact"], target: "old fact" },
    ];
    const produced = parsePlaybookOutput(raw, index, { skus: new Set([SKU]), updatable }).suggestions.flatMap((s) => [
      ...Object.keys(s.payload).filter((k) => !["kind", "play", "leadsAskAbout"].includes(k)).map((k) => `${s.payload.kind}.${k}`),
      `${s.payload.kind}.evidence`,
    ]);
    // "kind" and "play" route the item (rows per play class); leadsAskAbout is the first topic (validate.ts).
    expect([...new Set(produced)].filter((k) => !covered.has(k)).sort()).toEqual([]);
  });

  it("where each field lands and what the chat agent reads (today's truth, CONTRACT)", () => {
    expect(observed()).toEqual(CONTRACT);
  });

  it("the losses found are exactly KNOWN_LOSSES (a fix deletes its line; a new silent loss fails here)", () => {
    const losses = Object.entries(observed()).filter(([, r]) => r.read.includes("no")).map(([k]) => k).sort();
    expect(losses).toEqual(Object.keys(KNOWN_LOSSES).sort());
    for (const reason of Object.values(KNOWN_LOSSES)) expect(reason.length).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------
// Limits on both sides
// ---------------------------------------------------------------------------

/** The largest n in [1, hi] for which `ok(n)` holds (ok is monotone: true up to the limit). */
function largest(ok: (n: number) => boolean, hi = 6000): number {
  let lo = 0;
  let top = hi;
  while (lo < top) {
    const mid = Math.ceil((lo + top) / 2);
    if (ok(mid)) lo = mid; else top = mid - 1;
  }
  return lo;
}
const text = (n: number) => "a".repeat(n);
const IDX: CorpusIndex = new Map([["s", { kind: "text", title: "t", locators: new Set(["note"]), sections: [{ locator: "note", text: "q" }] }]]);
const E = [{ source_id: "s", locator: "note", quote: "q" }];
/** What validate.ts keeps of one item (the payload of the first suggestion of a kind). */
const parsed = (raw: Record<string, unknown>, kind: string): Record<string, unknown> | null =>
  (parsePlaybookOutput(raw, IDX, { skus: new Set([SKU]) }).suggestions.find((s) => s.payload.kind === kind)?.payload as Record<string, unknown> | undefined) ?? null;
/** Kept whole up to n: the parsed value is the same length as sent. */
const keeps = (raw: (n: number) => Record<string, unknown>, kind: string, field: string | ((p: Record<string, unknown>) => unknown)) => (n: number) => {
  const p = parsed(raw(n), kind);
  const v = p ? (typeof field === "string" ? p[field] : field(p)) : undefined;
  return typeof v === "string" ? v.length === n : Array.isArray(v) ? v.length === n : false;
};

const BASE_ROWS = (): PlaybookRowsInput => ({
  agentName: "A", goal: "G", tone: "T", outcomes: { orderForm: true, bankTransfer: false, meeting: true }, fields: [], objections: [],
  maxDiscount: "0", offerMeetingWhen: "", handOffWhen: "", neverDo: [],
});
const saves = (rows: (n: number) => Partial<PlaybookRowsInput>, read: (v: ReturnType<typeof defaultPlaybook>) => unknown) => (n: number) => {
  const r = parsePlaybookRows({ ...BASE_ROWS(), ...rows(n) });
  if (!r.ok) return false;
  const v = read(r.value);
  return typeof v === "string" ? v.length === n : Array.isArray(v) ? v.length === n : false;
};
const card = (part: "when" | "example" | "notThis" | "move", n: number) => ({
  when: part === "when" ? text(n) : "w", do: part === "move" ? [text(n), "m2"] : ["m1", "m2"], example: part === "example" ? text(n) : "x", notThis: part === "notThis" ? text(n) : "y",
});
const rawCard = (part: "when" | "example" | "not_this" | "move", n: number) => ({
  play_cards: [{ play: "fit", when: part === "when" ? text(n) : "w", moves: part === "move" ? [text(n), "m2"] : ["m1", "m2"], example: part === "example" ? text(n) : "x", not_this: part === "not_this" ? text(n) : "y", evidence: E }],
});

/** The record_playbook tool's own words for a property: its "at most N" (or "N to M" for a list), or null. */
function toolSays(path: string[]): number | null {
  let node = PIPELINE_TOOLS.find((x) => x.name === PLAYBOOK_TOOL)!.input_schema as unknown as Record<string, unknown>;
  for (const p of path) {
    if (p === "[]") { node = node.items as Record<string, unknown>; continue; }
    const props = (node.properties ?? (node.items as Record<string, unknown> | undefined)?.properties) as Record<string, Record<string, unknown>>;
    node = props[p];
  }
  const d = String(node.description ?? "");
  const most = /at most (\d+)/.exec(d);
  if (most) return Number(most[1]);
  const range = /(\d+) to (\d+) moves/.exec(d);
  return range ? Number(range[2]) : null;
}

type Limits = { tool: number | null; parse: number; save: number };

function limitsFound(): Record<string, Limits> {
  const maxMoves = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);
  return {
    "goal.text": {
      tool: toolSays(["goal", "text"]),
      parse: largest(keeps((n) => ({ goal: { text: text(n), text_he: "", evidence: E } }), "goal", "text")),
      save: largest(saves((n) => ({ goal: text(n) }), (v) => v.goal)),
    },
    "tone.text": {
      tool: toolSays(["tone", "text"]),
      parse: largest(keeps((n) => ({ tone: { text: text(n), text_he: "", evidence: E } }), "tone", "text")),
      save: largest(saves((n) => ({ tone: text(n) }), (v) => v.tone)),
    },
    "field.label": {
      tool: toolSays(["fields", "label"]),
      parse: largest(keeps((n) => ({ fields: [{ key: "k", label: text(n), stage: "helpful", evidence: E }] }), "field", "label")),
      save: largest(saves((n) => ({ fields: [{ label: text(n), stage: "optional" }] }), (v) => v.fields[0]?.label)),
    },
    "field.example": {
      tool: toolSays(["fields", "example_question"]),
      parse: largest(keeps((n) => ({ fields: [{ key: "k", label: "l", example_question: text(n), stage: "helpful", evidence: E }] }), "field", "example")),
      save: largest(saves((n) => ({ fields: [{ label: "l", stage: "optional", example: text(n) }] }), (v) => v.fields[0]?.example)),
    },
    "discovery_question.question": {
      tool: toolSays(["discovery_questions", "question"]),
      parse: largest(keeps((n) => ({ discovery_questions: [{ label: "l", question: text(n), role: "helpful", evidence: E }] }), "discovery_question", "question")),
      save: largest(saves((n) => ({ fields: [{ label: "l", stage: "optional", example: text(n) }] }), (v) => v.fields[0]?.example)),
    },
    "objection.objection": {
      tool: toolSays(["objections", "objection"]),
      parse: largest(keeps((n) => ({ objections: [{ objection: text(n), answer: "a", evidence: E }] }), "objection", "objection")),
      save: largest(saves((n) => ({ objections: [{ objection: text(n), answer: "a" }] }), (v) => v.objections[0]?.objection)),
    },
    "objection.answer": {
      tool: toolSays(["objections", "answer"]),
      parse: largest(keeps((n) => ({ objections: [{ objection: "o", answer: text(n), evidence: E }] }), "objection", "answer")),
      save: largest(saves((n) => ({ objections: [{ objection: "o", answer: text(n) }] }), (v) => v.objections[0]?.answer)),
    },
    "never.rule": {
      tool: toolSays(["never", "rule"]),
      parse: largest(keeps((n) => ({ never: [{ rule: text(n), evidence: E }] }), "never", "rule")),
      save: largest(saves((n) => ({ neverDo: [text(n)] }), (v) => v.neverDo[0])),
    },
    "limit.rule": {
      tool: toolSays(["limits", "rule"]),
      parse: largest(keeps((n) => ({ limits: [{ rule: text(n), setting: "other", evidence: E }] }), "limit", "rule")),
      // An exception's text, as applyLimitToPlaybook writes it (no editor types it).
      save: largest((n) => (applyLimitToPlaybook(defaultPlaybook("A", 0), { kind: "limit", rule: text(n), ruleHe: "", maxDiscountPercent: 0, setting: "exception" }, "exception", { id: "x", approvedAt: "", approvedBy: null }).exceptions?.[0]?.text.length ?? 0) === n),
    },
    "limit.when": {
      tool: toolSays(["limits", "condition"]),
      parse: largest(keeps((n) => ({ limits: [{ rule: "r", setting: "offer_meeting", condition: text(n), evidence: E }] }), "limit", "when")),
      save: largest(saves((n) => ({ offerMeetingWhen: text(n) }), (v) => v.offerMeetingWhen)),
    },
    "opener.topic": {
      tool: toolSays(["opener", "topics", "text"]),
      parse: largest(keeps((n) => ({ opener: { topics: [{ text: text(n), text_he: "" }], opening_question: "", evidence: E } }), "opener", (p) => (p.topics as { en: string }[] | undefined)?.[0]?.en)),
      save: largest(saves((n) => ({ opener: { topics: [{ en: text(n), he: "" }], defaultTopic: "0", question: { en: "", he: "" } } }), (v) => v.opener?.topics?.[0]?.en)),
    },
    "opener.question": {
      tool: toolSays(["opener", "opening_question"]),
      parse: largest(keeps((n) => ({ opener: { leads_ask_about: "", topics: [], opening_question: text(n), evidence: E } }), "opener", "openingQuestion")),
      save: largest(saves((n) => ({ opener: { topics: [], defaultTopic: "0", question: { en: text(n), he: "" } } }), (v) => v.opener?.question?.en)),
    },
    "play_content.content": {
      tool: toolSays(["play_content", "content"]),
      parse: largest(keeps((n) => ({ play_content: [{ play: "value", content: text(n), evidence: E }] }), "play_content", "content")),
      save: largest(saves((n) => ({ plays: { value: { facts: [{ text: text(n) }] } } }), (v) => v.plays?.value?.facts?.[0]?.text)),
    },
    "play_card.when": {
      tool: toolSays(["play_cards", "when"]),
      parse: largest(keeps((n) => rawCard("when", n), "play_card", "when")),
      save: largest((n) => { const c = parsePlayCard(card("when", n)); return c.ok && c.value.when.length === n; }),
    },
    "play_card.move": {
      tool: toolSays(["play_cards", "moves", "[]"]),
      parse: largest(keeps((n) => rawCard("move", n), "play_card", (p) => (p.do as string[])[0])),
      save: largest((n) => { const c = parsePlayCard(card("move", n)); return c.ok && c.value.do[0].length === n; }),
    },
    "play_card.moves": {
      tool: toolSays(["play_cards", "moves"]),
      parse: largest((n) => (parsed({ play_cards: [{ play: "fit", when: "w", moves: maxMoves(n), example: "x", not_this: "y", evidence: E }] }, "play_card")?.do as string[] | undefined)?.length === n, 20),
      save: largest((n) => { const c = parsePlayCard({ when: "w", do: maxMoves(n), example: "x", notThis: "y" }); return c.ok && c.value.do.length === n; }, 20),
    },
    "play_card.example": {
      tool: toolSays(["play_cards", "example"]),
      parse: largest(keeps((n) => rawCard("example", n), "play_card", "example")),
      save: largest((n) => { const c = parsePlayCard(card("example", n)); return c.ok && c.value.example.length === n; }),
    },
    "play_card.notThis": {
      tool: toolSays(["play_cards", "not_this"]),
      parse: largest(keeps((n) => rawCard("not_this", n), "play_card", "notThis")),
      save: largest((n) => { const c = parsePlayCard(card("notThis", n)); return c.ok && c.value.notThis.length === n; }),
    },
    "catalog_item.plainName": {
      tool: toolSays(["catalog_items", "plain_name"]),
      parse: largest(keeps((n) => ({ catalog_items: [{ sku: SKU, plain_name: text(n), value_line: "", evidence: E }] }), "catalog_item", "plainName")),
      save: largest((n) => { const r = parseItemEdit({ sku: SKU, name: "n", kind: "product", unit: "item", plainName: text(n) }, ["en"]); return r.ok && (r.value as { plainName?: string | null }).plainName?.length === n; }),
    },
    "catalog_item.valueLine": {
      tool: toolSays(["catalog_items", "value_line"]),
      parse: largest(keeps((n) => ({ catalog_items: [{ sku: SKU, plain_name: "", value_line: text(n), evidence: E }] }), "catalog_item", "valueLine")),
      save: largest((n) => { const r = parseItemEdit({ sku: SKU, name: "n", kind: "product", unit: "item", valueLine: text(n) }, ["en"]); return r.ok && (r.value as { valueLine?: string | null }).valueLine?.length === n; }),
    },
  };
}

/** Today's limits, pinned. */
const LIMITS_TODAY: Record<string, Limits> = {
  "goal.text": { tool: null, parse: 1000, save: 1000 },
  "tone.text": { tool: null, parse: 300, save: 300 },
  "field.label": { tool: null, parse: 60, save: 60 },
  "field.example": { tool: null, parse: 200, save: 200 },
  "discovery_question.question": { tool: null, parse: 200, save: 200 },
  "objection.objection": { tool: null, parse: 200, save: 200 },
  "objection.answer": { tool: null, parse: 600, save: 600 },
  "never.rule": { tool: null, parse: 200, save: 200 },
  "limit.rule": { tool: null, parse: 200, save: 200 },
  "limit.when": { tool: null, parse: 300, save: 500 },
  "opener.topic": { tool: 120, parse: 120, save: 120 },
  "opener.question": { tool: 200, parse: 200, save: 200 },
  "play_content.content": { tool: 600, parse: 600, save: 600 },
  "play_card.when": { tool: 200, parse: 300, save: 300 },
  "play_card.move": { tool: 200, parse: 300, save: 300 },
  "play_card.moves": { tool: 5, parse: 7, save: 7 },
  "play_card.example": { tool: 300, parse: 500, save: 500 },
  "play_card.notThis": { tool: 300, parse: 300, save: 300 },
  "catalog_item.plainName": { tool: 60, parse: 60, save: 60 },
  "catalog_item.valueLine": { tool: 140, parse: 140, save: 140 },
};

describe("analysis contract: the same limits on both sides", () => {
  it("each field's limits, probed on the real functions (today's truth)", () => {
    expect(limitsFound()).toEqual(LIMITS_TODAY);
  });

  it("list sizes: the merge and the editor agree", () => {
    const many = <T,>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
    const pb = defaultPlaybook("A", 0);
    const merged = mergeSuggestions({ ...pb, fields: [] }, many(40, (i) => ({ payload: { kind: "field", key: `k${i}`, label: `Label ${i}`, labelHe: "", stage: "optional", example: "", exampleHe: "", askedInCalls: 0 } as SuggestionPayload })));
    expect(merged.fields).toHaveLength(MAX_FIELDS);
    expect(parsePlaybookRows({ ...BASE_ROWS(), fields: many(MAX_FIELDS + 1, (i) => ({ label: `L${i}`, stage: "optional" })) }).ok).toBe(false);
    expect(parsePlaybookRows({ ...BASE_ROWS(), objections: many(MAX_OBJECTIONS + 1, (i) => ({ objection: `o${i}`, answer: "a" })) }).ok).toBe(false);
    expect(parsePlaybookRows({ ...BASE_ROWS(), objections: many(MAX_OBJECTIONS, (i) => ({ objection: `o${i}`, answer: "a" })) }).ok).toBe(true);
    expect(parsePlaybookRows({ ...BASE_ROWS(), neverDo: many(MAX_NEVER + 1, (i) => `n${i}`) }).ok).toBe(false);
    expect(parsePlaybookRows({ ...BASE_ROWS(), neverDo: many(MAX_NEVER, (i) => `n${i}`) }).ok).toBe(true);
    expect(parsePlaybookRows({ ...BASE_ROWS(), plays: { value: { facts: many(PLAY_FACTS_MAX + 1, (i) => ({ text: `f${i}` })) } } }).ok).toBe(false);
    expect(parsePlaybookRows({ ...BASE_ROWS(), opener: { topics: many(MAX_OPENER_TOPICS + 1, (i) => ({ en: `topic ${i}`, he: "" })), defaultTopic: "0", question: { en: "", he: "" } } }).ok).toBe(false);
  });

  it("the mismatches found are exactly KNOWN_LIMIT_MISMATCHES", () => {
    const found = limitsFound();
    const differ = Object.entries(found).filter(([, l]) => l.parse !== l.save || (l.tool !== null && l.tool !== l.parse)).map(([k]) => k);
    // A field key: validate takes a reserved key (leading underscore); the editor does not keep it.
    const reserved = parsed({ fields: [{ key: "_hidden", label: "Hidden", stage: "helpful", evidence: E }] }, "field")?.key === "_hidden";
    const editorKey = (() => { const r = parsePlaybookRows({ ...BASE_ROWS(), fields: [{ key: "_hidden", label: "Hidden", stage: "optional" }] }); return r.ok ? r.value.fields[0].key : null; })();
    if (reserved && editorKey !== "_hidden") differ.push("field.key");
    expect(differ.sort()).toEqual(Object.keys(KNOWN_LIMIT_MISMATCHES).sort());
  });
});
