/**
 * PAID eval of the lean chat agent (plan "Lean chat agent", Measure). NOT run by default, never in CI, never by a
 * test: it calls the real model (ANTHROPIC_API_KEY) and spends money, so it needs the owner's approval first
 * (CLAUDE.md "AI spend"). It refuses to run unless PAID_EVAL_APPROVED=1 is set, prints the estimated cost first,
 * caps the turns per conversation and stops at a spend cap.
 *
 *   PAID_EVAL_APPROVED=1 npx tsx scripts/eval-lean-agent.ts            # 5 scenarios x (old, V2)
 *   PAID_EVAL_APPROVED=1 EVAL_SCENARIOS=price-objection-offer EVAL_MAX_TURNS=8 EVAL_MAX_USD=3 npx tsx scripts/eval-lean-agent.ts
 *   npx tsx scripts/eval-lean-agent.ts --estimate                       # the estimate only (free)
 *
 * Each scenario is a fixed list of buyer lines (below), run as a test-lab chat on an in-memory database (PGlite, the
 * committed migrations; never DATABASE_URL), once on today's prompt and once on V2 (a V2-marked test chat). The
 * named failures are counted from each transcript (scripts/eval-lean-agent/failures.ts). Pass = V2 <= old on every
 * named failure and no failure type V2 has that old does not.
 * Since 4 Dec 2026 every chat runs V2 (AGENT_PROMPT_V2_CHAT on, lib/agent/v2/switch.ts) and the test lab's V2 marker
 * is gone, so both runs ("old" and "v2") are on whatever the switch says. To compare against the old prompt again,
 * run the "old" pass with the constant set back to false locally.
 */
import { createTestDb } from "../tests/helpers/db";
import { seedLeanAccount } from "../tests/helpers/agent-lean";
import { conversations, toolCalls, users } from "@/db/schema";
import { and, asc, eq } from "drizzle-orm";
import { AnthropicLlm, type LlmClient, type LlmRequest, type LlmResponse } from "@/lib/agent/llm";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { modelFor, priceTable } from "@/lib/ai/models";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { stableSystemPrompt } from "@/lib/agent/prompt";
import { chatStablePromptV2 } from "@/lib/agent/v2/prompt";
import { addCounts, countFailures, FAILURE_NAMES, type EvalTurn, type FailureCounts } from "./eval-lean-agent/failures";

/** The buyer's lines per scenario (10-12 turns each). The agent's replies vary; the buyer's do not. */
export const EVAL_SCENARIOS: Record<string, string[]> = {
  "price-objection-offer": [
    "We run 2 restaurant kitchens with 6 fridges and want alerts when one gets warm.", "Yes, sounds right.",
    "Hmm, that is too expensive for us.", "More than we planned.", "Can you do better on the price?", "What would that come to?",
    "OK, let's do that.", "How long until it is installed?", "Fine. Send me the form.", "Do I pay now or later?", "Thanks.",
  ],
  "think-partner": [
    "We have a café with 3 fridges.", "Just the one site.", "Sounds good.", "I need to think about it with my partner.",
    "My partner decides on spending.", "Mostly the cost and whether it is hard to set up.", "Can you write that up for him?",
    "Message me tomorrow at 10 after I talk to him.", "Thanks.", "One more thing, is there a warranty?",
  ],
  "early-price": [
    "How much is it?", "One restaurant, 3 fridges.", "And the monthly part?", "Is installation included?", "OK, what do I get exactly?",
    "Sounds right.", "Is that the final price?", "Send the form please.", "Done, I signed.", "Thanks.",
  ],
  "quantity-missing": [
    "We have a bakery and want to watch our fridges.", "Sounds good.", "Not sure yet.", "Let's just see a price.",
    "Actually we have 2 bakeries.", "Each has 4 fridges.", "OK.", "Send it.", "Is delivery included?", "Thanks.",
  ],
  "booking-order-form": [
    "We run 2 restaurant kitchens with 6 fridges and want alerts when one gets warm.", "Yes, sounds right.",
    "Can I talk to someone before I sign?", "I want to ask about the installation.", "Tomorrow afternoon would be good.",
    "Actually, just send me the form.", "How do I pay?", "OK.", "Thanks.", "Bye.",
  ],
};

const MAX_TURNS = Math.max(1, Math.min(15, Number(process.env.EVAL_MAX_TURNS) || 12));
/** Model rounds a turn takes on average, for the estimate (a turn may use up to 9). */
const ROUNDS_PER_TURN = 2.5;
/** Output tokens per round, thinking included, for the estimate. */
const OUTPUT_PER_ROUND = 900;
/** Tokens of the tool list, the history and the per-turn block per round, for the estimate (besides the stable prompt). */
const OTHER_INPUT_PER_ROUND = 9_000;

/** The estimated cost in USD of the run (no prompt caching assumed: an upper estimate). */
export function estimateUsd(scenarioIds: readonly string[], maxTurns = MAX_TURNS, model = modelFor("agent")): { usd: number; calls: number; detail: string } {
  const price = priceTable()[model] ?? { input: 2, output: 10 };
  const seller = { tradeName: "Acme", currency: "ILS", languages: ["en"] };
  const pb = defaultPlaybook("Acme", 700);
  const stable = { old: stableSystemPrompt(pb, seller).length / 4, v2: chatStablePromptV2(pb, seller).length / 4 };
  let usd = 0;
  let calls = 0;
  for (const id of scenarioIds) {
    const turns = Math.min(maxTurns, EVAL_SCENARIOS[id]?.length ?? 0);
    for (const path of ["old", "v2"] as const) {
      const rounds = turns * ROUNDS_PER_TURN;
      calls += rounds;
      usd += (rounds * (stable[path] + OTHER_INPUT_PER_ROUND) * price.input + rounds * OUTPUT_PER_ROUND * price.output) / 1_000_000;
    }
  }
  return { usd, calls: Math.round(calls), detail: `${scenarioIds.length} scenarios x 2 prompts, up to ${maxTurns} turns, ~${ROUNDS_PER_TURN} model calls per turn, ${model} at $${price.input}/$${price.output} per MTok, no cache` };
}

/** A model client that counts spend and stops at the cap. */
class CappedLlm implements LlmClient {
  spentUsd = 0;
  calls = 0;
  constructor(private inner: LlmClient, private capUsd: number) {}
  async create(req: LlmRequest): Promise<LlmResponse> {
    if (this.spentUsd >= this.capUsd) throw new Error(`[eval] spend cap reached ($${this.capUsd.toFixed(2)})`);
    const res = await this.inner.create(req);
    const p = priceTable()[res.model] ?? priceTable()[modelFor("agent")] ?? { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5 };
    const u = res.usage;
    this.spentUsd += (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * (p.cacheRead ?? 0) + (u.cacheWriteTokens ?? 0) * (p.cacheWrite5m ?? 0)) / 1_000_000;
    this.calls++;
    return res;
  }
}

async function main() {
  const ids = (process.env.EVAL_SCENARIOS?.split(",").map((s) => s.trim()).filter(Boolean) ?? Object.keys(EVAL_SCENARIOS)).filter((id) => id in EVAL_SCENARIOS);
  const est = estimateUsd(ids);
  console.log(`[eval] estimated cost: about $${est.usd.toFixed(2)} (${est.calls} model calls; ${est.detail}).`);
  if (process.argv.includes("--estimate")) return;
  if (process.env.PAID_EVAL_APPROVED !== "1") {
    console.error("[eval] refused: this run calls the paid model. Set PAID_EVAL_APPROVED=1 only after the owner approved this run and its estimate.");
    process.exitCode = 2;
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("[eval] refused: ANTHROPIC_API_KEY is not set.");
    process.exitCode = 2;
    return;
  }
  const cap = Number(process.env.EVAL_MAX_USD) || Math.ceil(est.usd * 1.25 * 100) / 100;
  console.log(`[eval] spend cap: $${cap.toFixed(2)} (EVAL_MAX_USD). Turns capped at ${MAX_TURNS} per conversation.`);
  const t = await createTestDb();
  const db = t.db;
  const llm = new CappedLlm(new AnthropicLlm(), cap);
  const [admin] = await db.insert(users).values({ clerkId: "eval", email: "eval@x.test", firstName: "Eval", role: "super_admin" }).returning();
  const totals: Record<"old" | "v2", FailureCounts> = { old: zero(), v2: zero() };
  try {
    for (const id of ids) {
      for (const path of ["old", "v2"] as const) {
        const acc = await seedLeanAccount(db, admin.id, `Eval${id.replace(/[^a-z]/g, "")}${path}`);
        const c = (await startTestLabChat(db, acc, admin.id, { language: "en" }))!;
        const turns: EvalTurn[] = [];
        for (const buyer of EVAL_SCENARIOS[id].slice(0, MAX_TURNS)) {
          const r = await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: buyer, trigger: "paid eval" });
          const rows = r.status === "replied"
            ? await db.select().from(toolCalls).where(and(eq(toolCalls.accountId, acc), eq(toolCalls.messageId, r.messageId))).orderBy(asc(toolCalls.sequence))
            : [];
          turns.push({ buyer, reply: r.status === "replied" ? r.text : `(${r.status})`, calls: rows.map((x) => ({ name: x.name, input: x.input, result: x.result as Record<string, unknown>, outcome: x.outcome })) });
          console.log(`[eval] ${id} ${path} | buyer: ${buyer}\n[eval] ${id} ${path} | agent: ${turns.at(-1)!.reply}`);
          const [conv] = await db.select({ status: conversations.status }).from(conversations).where(eq(conversations.id, c.conversationId));
          if (r.status !== "replied" || conv?.status !== "open") break;
        }
        const counts = countFailures(turns);
        totals[path] = addCounts(totals[path], counts);
        console.log(`[eval] ${id} ${path} failures: ${JSON.stringify(counts)}`);
      }
    }
  } finally {
    console.log(`[eval] spent: about $${llm.spentUsd.toFixed(2)} in ${llm.calls} model calls.`);
    await t.close();
  }
  const worse = FAILURE_NAMES.filter((k) => totals.v2[k] > totals.old[k]);
  const newTypes = FAILURE_NAMES.filter((k) => totals.v2[k] > 0 && totals.old[k] === 0);
  console.log(`[eval] totals old: ${JSON.stringify(totals.old)}`);
  console.log(`[eval] totals v2:  ${JSON.stringify(totals.v2)}`);
  console.log(worse.length || newTypes.length ? `[eval] FAIL: V2 worse on ${worse.join(", ") || "-"}; new failure types: ${newTypes.join(", ") || "-"}` : "[eval] PASS: V2 <= old on every named failure, no new failure type.");
}

const zero = (): FailureCounts => Object.fromEntries(FAILURE_NAMES.map((k) => [k, 0])) as FailureCounts;

// Runs only as a script (npx tsx scripts/eval-lean-agent.ts), never on import.
if (process.argv[1]?.endsWith("eval-lean-agent.ts")) void main();
