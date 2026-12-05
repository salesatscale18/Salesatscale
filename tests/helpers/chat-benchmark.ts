/**
 * Chat benchmark conversations (docs/BENCHMARKS.md, "Chat set"; the channel-neutral part is tests/helpers/benchmark.ts):
 * each scenario is a list of buyer messages, each with the scripted model rounds of that turn (ScriptedLlm), run as a
 * test-lab chat through the REAL V2 chat turn (lib/agent/turn.ts runBuyerTurn) and the REAL tools. No paid call: the
 * scripted model never reaches a provider.
 *
 * The record of a run is what the baseline keeps: the stable prompt's and the tool list's size and hash, and per turn
 * the per-turn context's hash, its "## Price question" block, a hash of every request the model got, the tools called
 * in order, every tool result as the model read it (its V2 view), the reply and how the turn ended. Ids, quote numbers,
 * offer ids, links, dates and clock times are masked (agent-lean.ts normalizedRequest, then benchmark.ts maskValue).
 */
import { createHash } from "node:crypto";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { addFact, ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { saveDraftSalesSettings } from "@/lib/agent/playbook-save";
import type { SalesSettingsInput } from "@/lib/sales-core";
import type { LlmRequest } from "@/lib/agent/llm";
import { ScriptedLlm } from "@/lib/agent/llm";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { saveLegalSection } from "@/lib/orders/settings";
import { instructionsPrint, maskText, maskValue } from "./benchmark";
import { normalizedRequest, type Round } from "./agent-lean";
import { seedCatalog, seedPricing } from "./pricing";
import type { TestDb } from "./db";

/** One buyer message and the scripted model rounds that answer it. */
export type ChatBenchTurn = { buyer: string; rounds: Round[] };

export type ChatBenchScenario = {
  id: string;
  /** What the scenario covers, one line (kept in the baseline next to its record). */
  title: string;
  turns: ChatBenchTurn[];
  /** Sales settings stored on the scenario's own account (absent: the shared account, every default). */
  settings?: SalesSettingsInput;
};

/** One tool result as the model read it (masked). */
export type ChatBenchResult = { tool: string; result: unknown };

export type ChatBenchTurnRecord = {
  buyer: string;
  /** How the turn ended (runBuyerTurn's status) and the reply sent (masked). */
  status: string;
  reply: string;
  /** The per-turn context (system[1]) of the turn's first request: size and hash. */
  context: { chars: number; sha256: string };
  /** The per-turn "## Price question" block of the first request, or null when there is none. */
  price_block: string | null;
  /** Every request of the turn (system, tools and messages, normalized): a short hash each. */
  requests: string[];
  /** The tools the model called, in order. */
  calls: string[];
  /** Every tool result as the model read it (its V2 view), in the order called. */
  results: ChatBenchResult[];
};

export type ChatBenchRecord = {
  title: string;
  /** The stable prompt (system[0]) and the tool list of the first request. */
  prompt: { chars: number; sha256: string };
  tools: { count: number; sha256: string };
  turns: ChatBenchTurnRecord[];
};

/** The raw run next to its record, for a test's own checks on top of the baseline. */
export type ChatBenchRun = { record: ChatBenchRecord; requests: LlmRequest[][]; conversationId: string; leadId: string };

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

type Normalized = { system: string[]; tools: unknown[]; messages: { role: string; content: unknown }[] };

/** The tool_use blocks of a message's content. */
const toolUses = (content: unknown): { id: string; name: string }[] =>
  Array.isArray(content) ? (content as { type: string; id: string; name: string }[]).filter((b) => b.type === "tool_use") : [];
/** The tool results of a message's content, parsed. */
const toolResults = (content: unknown): unknown[] =>
  Array.isArray(content)
    ? (content as { type: string; content?: unknown }[]).filter((b) => b.type === "tool_result").map((b) => (typeof b.content === "string" ? JSON.parse(b.content) : b.content))
    : [];

const PRICE_BLOCK = /## Price question\n[^\n]*/;

/**
 * Runs one scenario as a new test-lab chat on `accountId` (the draft version), with ScriptedLlm only, and returns its
 * record. A round the script lacks fails the turn (ScriptedLlm throws), which the record shows in `status`.
 */
export async function runChatBenchmark(db: TestDb, accountId: string, userId: string, s: ChatBenchScenario): Promise<ChatBenchRun> {
  const c = (await startTestLabChat(db, accountId, userId, { language: "en" }))!;
  const turns: ChatBenchTurnRecord[] = [];
  const all: LlmRequest[][] = [];
  for (const turn of s.turns) {
    const llm = new ScriptedLlm([...turn.rounds]);
    const r = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: turn.buyer, trigger: "test lab" });
    all.push(llm.requests);
    const norm = llm.requests.map((q) => normalizedRequest(q) as Normalized);
    const calls: string[] = [];
    const results: ChatBenchResult[] = [];
    // Each request after the first answers the round before it: the assistant's tool calls, then their results.
    for (const q of norm.slice(1)) {
      const uses = toolUses(q.messages.at(-2)?.content);
      const res = toolResults(q.messages.at(-1)?.content);
      uses.forEach((u, i) => {
        calls.push(u.name);
        results.push({ tool: u.name, result: maskValue(res[i] ?? null) });
      });
    }
    const first = norm[0];
    const context = maskText(first?.system[1] ?? "");
    turns.push({
      buyer: turn.buyer,
      status: r.status,
      reply: r.status === "replied" ? maskText(r.text.replace(/https?:\/\/\S+/g, "<url>")) : "",
      context: instructionsPrint(context),
      price_block: PRICE_BLOCK.exec(context)?.[0] ?? null,
      requests: norm.map((q) => hash(maskText(JSON.stringify(q)))),
      calls,
      results,
    });
  }
  const first = all[0]?.[0] ? (normalizedRequest(all[0][0]) as Normalized) : null;
  const record: ChatBenchRecord = {
    title: s.title,
    prompt: instructionsPrint(first?.system[0] ?? ""),
    tools: { count: first?.tools.length ?? 0, sha256: hash(JSON.stringify(first?.tools ?? [])) },
    turns,
  };
  return { record, requests: all, conversationId: c.conversationId, leadId: c.leadId };
}

/**
 * The benchmark account: the lean scenarios' catalog (sensors, a gateway per site, a monthly plan, installation),
 * prices including 18% VAT with two volume prices on the sensor (from 10 and from 50), one approved fact, the sales
 * terms and a 7% general discount. No sales settings stored: every default (`opts.settings`: these stored on the draft;
 * `opts.pricesIncludeTax` false: the same prices on a list before VAT).
 */
export async function seedChatBenchAccount(
  db: TestDb, userId: string, tradeName: string, opts: { settings?: SalesSettingsInput; pricesIncludeTax?: boolean } = {},
): Promise<string> {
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
    { sku: "SNS-200", oneTime: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }, { minQty: 50, priceMinor: 47_200 }] },
    { sku: "GW-10", oneTime: 66_000 },
    { sku: "PLAN-M", recurring: 9_000 },
    { sku: "SVC-INST" },
  ], { userId, ...(opts.pricesIncludeTax === false ? { pricesIncludeTax: false } : {}) });
  await addFact(db, { userId, actingAs: false }, acc, { topic: "Warranty", statement: "Sensors have a 24-month warranty.", sourceLabel: "Product sheet p.2" });
  await saveLegalSection(db, acc, userId, { sectionKey: "sales_terms", title: "Sales terms", language: "en", body: "Terms" });
  const draft = await ensureDraftVersion(db, acc);
  await saveDraftPlaybook(db, acc, { ...draft.playbook, maxDiscountBp: 700 });
  if (opts.settings) {
    const r = await saveDraftSalesSettings(db, acc, opts.settings);
    if (!r.ok) throw new Error(JSON.stringify(r));
  }
  return acc;
}
