/**
 * The five measurement scenarios of the lean chat agent (scratchpad plan "Measure"), scripted for ScriptedLlm (no
 * model is ever called): price objection with a standing offer; "think with my partner"; early price ask; quantity
 * missing at the recommendation; booking a call and the order form. Each scenario is a list of buyer turns; each turn
 * is the scripted model rounds of that turn. `v2`: the chat runs on the V2 prompt (AGENT_PROMPT_V2_CHAT, on for every
 * chat since 4 Dec 2026), whose update_deal_state also takes `done`. The same scripts drive the OFF (rollback) snapshot
 * (tests/integration/agent-lean-off.test.ts) and the V2 request checks (tests/integration/agent-lean-v2.test.ts).
 */
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { addFact, ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { ScriptedLlm, type Block, type LlmRequest } from "@/lib/agent/llm";
import { runBuyerTurn } from "@/lib/agent/turn";
import { saveLegalSection } from "@/lib/orders/settings";
import { seedCatalog, seedPricing } from "./pricing";
import type { TestDb } from "./db";

export const use = (id: string, name: string, input: unknown): Block => ({ type: "tool_use", id, name, input });
export const say = (text: string): Block => ({ type: "text", text });

/** One scripted model round: what the model answers, given the request it got. */
export type Round = (req: LlmRequest) => { content: Block[] };
export type Turn = { buyer: string; rounds: (v2: boolean) => Round[] };
export type Scenario = { id: string; title: string; turns: Turn[] };

/** The JSON of the last tool results in a request (the newest user message), by tool_use id order. */
export function lastResults(req: LlmRequest): Record<string, unknown>[] {
  const last = req.messages.at(-1);
  if (!last || !Array.isArray(last.content)) return [];
  return (last.content as { type: string; content?: unknown }[])
    .filter((b) => b.type === "tool_result" && typeof b.content === "string")
    .map((b) => JSON.parse(b.content as string) as Record<string, unknown>);
}

/** Every tool result in a request (history and this turn's rounds), oldest first. */
export function allResults(req: LlmRequest): Record<string, unknown>[] {
  return req.messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string; content?: unknown }[]) : []))
    .filter((b) => b.type === "tool_result" && typeof b.content === "string")
    .map((b) => JSON.parse(b.content as string) as Record<string, unknown>);
}

/** The offer of the newest check_offer result in a request: its id and discount. */
export function offerOf(req: LlmRequest): { id: string; pct: number } {
  for (const r of allResults(req).reverse()) {
    const o = r.offer as { offer_id?: unknown; discount_percent?: unknown } | null | undefined;
    if (o && typeof o.offer_id === "string") return { id: o.offer_id, pct: Number(o.discount_percent) || 0 };
  }
  return { id: "OF-none", pct: 0 };
}

/**
 * The quote reference ("Q-1001", a test lead's "T-1") of the newest create_quote result in a request, else of the
 * per-turn facts.
 */
export function quoteRef(req: LlmRequest): string {
  for (const r of lastResults(req).reverse()) if (typeof r.quote === "string") return r.quote.split(" ")[0];
  const m = /([QT]-\d+) v\d+/.exec(req.system[1]) ?? /([QT]-\d+) v\d+/.exec(JSON.stringify(req.messages));
  return m?.[1] ?? "Q-0";
}

type DealArgs = {
  updates?: { key: string; value: string; provenance: "buyer" | "inferred" }[];
  objection?: { play: string; buyer_words: string; step: number | null; attempt: boolean; status: "open" | "settled" | "dropped" } | null;
  recommendation_confirmed?: boolean | null;
  price_asked?: boolean | null;
  asked?: string[] | null;
  done?: string[] | null;
};

/** update_deal_state's input; `done` only on the V2 path (its tool takes it). */
export const deal = (v2: boolean, a: DealArgs) => ({
  updates: a.updates ?? [], next_step: null, objection: a.objection ?? null,
  recommendation_confirmed: a.recommendation_confirmed ?? null, price_asked: a.price_asked ?? null, asked: a.asked ?? null,
  ...(v2 ? { done: a.done ?? null } : {}),
});

export const quoteArgs = (lines: { sku: string; qty: number }[], sites: number | null, extra: Record<string, unknown> = {}) => ({
  lines, discount_percent: 0, offer: null, sites, remove_auto_added: null, exception: null, headline: "Fridge monitoring for your kitchens", assumed: null, ...extra,
});

export const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const SMALL = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];

/** Turns 1-2 that every quoted scenario shares: needs learned and recommended, then confirmed and quoted. */
export const toQuote = (p: string, lines = SET, sites = 2): Turn[] => [
  {
    buyer: "We run 2 restaurant kitchens with 6 fridges and want alerts when one gets warm.",
    rounds: (v2) => [
      () => ({ content: [use(`${p}-1a`, "update_deal_state", deal(v2, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: String(sites), provenance: "buyer" }] })), use(`${p}-1b`, "search_catalog", { query: "sensor gateway plan" })] }),
      () => ({ content: [use(`${p}-1c`, "update_deal_state", deal(v2, { done: ["recommendation_given"] }))] }),
      () => ({ content: [say("Got it, two kitchens with six fridges. What fits is six fridge sensors with a gateway and the monitoring plan for each kitchen. You get an alert before food spoils. Does that sound like what you need?")] }),
    ],
  },
  {
    buyer: "Yes, sounds right.",
    rounds: (v2) => [
      () => ({ content: [use(`${p}-2a`, "update_deal_state", deal(v2, { recommendation_confirmed: true })), use(`${p}-2b`, "check_fit", { lines, sites })] }),
      () => ({ content: [use(`${p}-2c`, "create_quote", quoteArgs(lines, sites))] }),
      () => ({ content: [use(`${p}-2d`, "update_deal_state", deal(v2, { done: ["order_form_offered"] }))] }),
      () => ({ content: [say("If this looks right, I'll send the order form now. Shall I?")] }),
    ],
  },
];

export const SCENARIOS: Scenario[] = [
  {
    id: "price-objection-offer",
    title: "Price objection with a standing offer",
    turns: [
      ...toQuote("po"),
      {
        buyer: "Hmm, that is too expensive for us.",
        rounds: (v2) => [
          () => ({ content: [use("po-3a", "update_deal_state", deal(v2, { objection: { play: "too_expensive", buyer_words: "too expensive for us", step: 1, attempt: false, status: "open" } }))] }),
          () => ({ content: [say("I understand. Is it more than you planned to spend, or more than another offer you have?")] }),
        ],
      },
      {
        buyer: "More than we planned. Can you do better on the price?",
        rounds: (v2) => [
          () => ({ content: [use("po-4a", "update_deal_state", deal(v2, { objection: { play: "too_expensive", buyer_words: "more than we planned", step: 4, attempt: true, status: "open" } }))] }),
          (req) => ({ content: [use("po-4b", "check_offer", { quote: quoteRef(req), reason: "next", lines: null, sites: null })] }),
          () => ({ content: [say("I can offer a lower price on the one-time charges if that works for you. Shall I update the quote?")] }),
        ],
      },
      {
        buyer: "OK, let's do that.",
        rounds: (v2) => [
          () => ({ content: [use("po-5a", "update_deal_state", deal(v2, { objection: { play: "too_expensive", buyer_words: "more than we planned", step: null, attempt: false, status: "settled" } }))] }),
          (req) => ({ content: [use("po-5b", "create_quote", quoteArgs(SET, 2, { offer: offerOf(req).id, discount_percent: offerOf(req).pct }))] }),
          () => ({ content: [say("Done, the updated quote is above. Shall I send the order form now?")] }),
        ],
      },
      {
        buyer: "Yes please send it.",
        rounds: () => [
          (req) => ({ content: [use("po-6a", "send_order_form", { quote: quoteRef(req) })] }),
          () => ({ content: [say("Here it is: fill in your company details, sign and pay.")] }),
        ],
      },
    ],
  },
  {
    id: "think-partner",
    title: "\"I need to think with my partner\"",
    turns: [
      ...toQuote("tp"),
      {
        buyer: "I need to think about it with my partner.",
        rounds: (v2) => [
          () => ({ content: [use("tp-3a", "update_deal_state", deal(v2, { objection: { play: "need_to_think", buyer_words: "think about it with my partner", step: 1, attempt: false, status: "open" } }))] }),
          () => ({ content: [say("Of course. Is it the price, whether it fits, or does your partner need to agree?")] }),
        ],
      },
      {
        buyer: "My partner decides on spending.",
        rounds: (v2) => [
          () => ({ content: [use("tp-4a", "update_deal_state", deal(v2, { objection: { play: "need_to_think", buyer_words: "my partner decides on spending", step: 3, attempt: true, status: "open" } }))] }),
          () => ({ content: [say("What will matter most to your partner? I can write a short summary for them.")] }),
        ],
      },
      {
        buyer: "The cost. Message me tomorrow at 10 after I talk to him.",
        rounds: () => [
          () => ({ content: [use("tp-5a", "schedule_follow_up", { due_at: `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T10:00`, topic: "the quote, after talking to the partner", buyer_named_time: true })] }),
          () => ({ content: [say("Done, I'll message you then.")] }),
        ],
      },
    ],
  },
  {
    id: "early-price",
    title: "Early price ask",
    turns: [
      {
        buyer: "How much is it?",
        rounds: (v2) => [
          () => ({ content: [use("ep-1a", "update_deal_state", deal(v2, { price_asked: true, asked: ["sites"] })), use("ep-1b", "search_catalog", { query: "sensor" })] }),
          () => ({ content: [say("Sensors start from ₪590 each, and the total depends on how many kitchens you have. How many sites is it for?")] }),
          // V2 (P1, 14 Dec 2026): on the first ask the lookup withholds prices, so the figure check refuses ₪590 once
          // and the model writes the reply again.
          ...(v2 ? [() => ({ content: [say("Happy to give you the price; it depends on how many kitchens you have. How many sites is it for?")] })] : []),
        ],
      },
      {
        buyer: "One restaurant, 3 fridges.",
        rounds: (v2) => [
          () => ({ content: [use("ep-2a", "update_deal_state", deal(v2, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] })), use("ep-2b", "check_fit", { lines: SMALL, sites: 1 })] }),
          () => ({ content: [use("ep-2c", "create_quote", quoteArgs(SMALL, 1))] }),
          () => ({ content: [say("If this looks right, I'll send the order form now. Shall I?")] }),
        ],
      },
    ],
  },
  {
    id: "quantity-missing",
    title: "Quantity missing at the recommendation",
    turns: [
      {
        buyer: "We have a bakery and want to watch our fridges.",
        rounds: (v2) => [
          () => ({ content: [use("qm-1a", "update_deal_state", deal(v2, { updates: [{ key: "business_type", value: "Bakery", provenance: "buyer" }], done: ["recommendation_given"] })), use("qm-1b", "search_catalog", { query: "sensor" })] }),
          () => ({ content: [say("Got it, a bakery. What fits is a sensor for each fridge with a gateway and the monitoring plan. You get an alert before anything spoils. Does that sound right?")] }),
        ],
      },
      {
        buyer: "Sounds good.",
        rounds: (v2) => [
          () => ({ content: [use("qm-2a", "update_deal_state", deal(v2, { recommendation_confirmed: true })), use("qm-2b", "create_quote", quoteArgs(SMALL, null))] }),
          () => ({ content: [use("qm-2c", "update_deal_state", deal(v2, { asked: ["sites"] }))] }),
          () => ({ content: [say("Great. How many sites is it for?")] }),
        ],
      },
      {
        buyer: "Not sure yet.",
        rounds: (v2) => [
          () => ({ content: [use("qm-3a", "update_deal_state", deal(v2, { asked: ["sites"] }))] }),
          () => ({ content: [say("Most bakeries start with one site. Is it just the one bakery?")] }),
        ],
      },
      {
        buyer: "Let's just see a price.",
        rounds: () => [
          () => ({ content: [use("qm-4a", "create_quote", quoteArgs(SMALL, 1, { assumed: [{ key: "sites", value: "1" }] }))] }),
          () => ({ content: [say("I've quoted for one site; tell me if that's different. Shall I send the order form?")] }),
        ],
      },
    ],
  },
  {
    id: "booking-order-form",
    title: "Booking a call, then the order form",
    turns: [
      ...toQuote("bo"),
      {
        buyer: "Can I talk to someone before I sign?",
        rounds: () => [
          () => ({ content: [use("bo-3a", "request_callback", { brief: "Questions before signing the quote", time: null })] }),
          () => ({ content: [say("Of course. Pick a time that suits you on the card below.")] }),
        ],
      },
      {
        buyer: "Actually, just send me the form.",
        rounds: () => [
          (req) => ({ content: [use("bo-4a", "send_order_form", { quote: quoteRef(req) })] }),
          () => ({ content: [say("Here it is: fill in your company details, sign and pay.")] }),
        ],
      },
    ],
  },
];

/** An account with the scenarios' catalog (sensors), prices, one approved fact and offers (7% general). */
export async function seedLeanAccount(db: TestDb, userId: string, tradeName: string): Promise<string> {
  const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${tradeName.toLowerCase()}@x.test` });
  if (!p.ok) throw new Error("account");
  const acc = (await createAccount(db, { userId, actingAs: false }, p.value)).account.id;
  await seedCatalog(db, acc, [
    { sku: "SNS-200", name: "Wireless fridge sensor", unit: "device", plainName: "fridge sensor", valueLine: "An alert on your phone before food spoils." },
    { sku: "GW-10", name: "Site gateway", unit: "site", plainName: "gateway" },
    { sku: "PLAN-M", name: "Monitoring plan", unit: "site", kind: "service", plainName: "monitoring plan" },
    { sku: "SVC-INST", name: "Installation", unit: "site", kind: "service" },
  ], [
    { kind: "requires", sku: "SNS-200", oneOf: ["GW-10"], perSite: true },
    { kind: "auto_add", sku: "SVC-INST", whenAnyOf: ["GW-10"], qty: "sites", removable: true },
  ]);
  await seedPricing(db, acc, [
    { sku: "SNS-200", oneTime: 59_000 },
    { sku: "GW-10", oneTime: 66_000 },
    { sku: "PLAN-M", recurring: 9_000 },
    { sku: "SVC-INST" },
  ], { userId });
  await addFact(db, { userId, actingAs: false }, acc, { topic: "Warranty", statement: "Sensors have a 24-month warranty.", sourceLabel: "Product sheet p.2" });
  await saveLegalSection(db, acc, userId, { sectionKey: "sales_terms", title: "Sales terms", language: "en", body: "Terms" });
  const draft = await ensureDraftVersion(db, acc);
  await saveDraftPlaybook(db, acc, { ...draft.playbook, maxDiscountBp: 700 });
  return acc;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MONTHS = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*";
const DAYS = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*";

/**
 * A request as plain JSON with what changes from run to run replaced: ids (row ids, tool_use ids made from them,
 * links), timestamps, dates and clock times (the delivery estimate, valid-until, local time now).
 */
export function normalizedRequest(req: LlmRequest): unknown {
  const text = JSON.stringify({ system: req.system, tools: req.tools, messages: req.messages })
    .replace(UUID, "<id>")
    .replace(/toolu_h_[A-Za-z0-9_-]+/g, "toolu_h_<id>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?/g, "<datetime>")
    .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
    .replace(new RegExp(`(?:${DAYS},? )?\\d{1,2} ${MONTHS}(?: \\d{4})?`, "g"), "<day>")
    .replace(new RegExp(`${MONTHS} \\d{1,2}(?:, \\d{4})?`, "g"), "<day>")
    .replace(/\b\d{1,2}:\d{2}\b/g, "<time>")
    .replace(/UTC[+-]\d{2}:\d{2}/g, "UTC<offset>")
    .replace(/https?:\/\/[^\s"\\]+/g, "<url>");
  return JSON.parse(text);
}

/** One scenario run: the requests of each turn, and each turn's result. */
export type ScenarioRun = { conversationId: string; leadId: string; turns: { buyer: string; requests: LlmRequest[]; status: string; text: string }[] };

/**
 * Runs a scenario on a conversation `start` makes (a test-lab chat), with ScriptedLlm only. Every round's request is
 * kept. A round the script lacks fails the turn (ScriptedLlm throws), which the caller sees in `status`.
 */
export async function runScenario(
  db: TestDb, accountId: string, scenario: Scenario, v2: boolean, start: () => Promise<{ conversationId: string; leadId: string }>,
): Promise<ScenarioRun> {
  const c = await start();
  const out: ScenarioRun = { conversationId: c.conversationId, leadId: c.leadId, turns: [] };
  for (const turn of scenario.turns) {
    const llm = new ScriptedLlm(turn.rounds(v2));
    const r = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: turn.buyer, trigger: "test lab" });
    out.turns.push({ buyer: turn.buyer, requests: llm.requests, status: r.status, text: r.status === "replied" ? r.text : "" });
  }
  return out;
}
