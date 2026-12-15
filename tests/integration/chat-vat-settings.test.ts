/**
 * Chat follows the VAT sales settings (Dec 2026) on a price list BEFORE VAT, through the real V2 chat turn and tools
 * (ScriptedLlm only, no paid call): `amounts_said: including_vat` with `mention_vat: always`. The VAT is added once
 * (catalog, check_fit lines, totals, unit prices, price logic), the including-VAT amounts are stored beside the result
 * (the figure check accepts them; the history replays them), and the before-VAT ones sit under the `vat` fact.
 * The list-including-VAT side runs in the chat benchmark (tests/integration/chat-benchmark.test.ts "including_vat").
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { toolCalls, users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { allResults, deal, lastResults, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchRun } from "../helpers/chat-benchmark";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let run: ChatBenchRun;

const SMALL = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
type Unit = { items: { item: string; price?: string; fee?: string; volume?: string[] }[]; say_basis?: string; vat: Record<string, unknown> };
const unitOf = (req: LlmRequest) => (lastResults(req).find((r) => r.price_question)!.price_question as { unit_prices: Unit }).unit_prices;
const quoteOf = (req: LlmRequest) => allResults(req).reverse().find((r) => r.price_logic) as { totals: Record<string, string>; vat: Record<string, string>; price_logic: { totals: string[] } };

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_chat_vat_settings", email: "chat-vat-settings@platform.test", role: "super_admin" }).returning();
  // The benchmark's catalog with the same amounts on a list before VAT: sensor ₪590, gateway ₪660, plan ₪90/month.
  const acc = await seedChatBenchAccount(db, u.id, "Vatsettings", { pricesIncludeTax: false, settings: { amounts_said: "including_vat", mention_vat: "always" } });
  run = await runChatBenchmark(db, acc, u.id, {
    id: "incl-always", title: "Including VAT, always mentioned, list before VAT",
    turns: [
      {
        buyer: "Hi, we need 12 sensors. How much does it cost?",
        rounds: [
          () => ({ content: [use("ia-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
        ],
      },
      {
        buyer: "Just tell me the price please.",
        rounds: [
          () => ({ content: [use("ia-2a", "update_deal_state", deal(true, { price_asked: true })), use("ia-2b", "search_catalog", { query: "sensor gateway plan" })] }),
          (req) => ({ content: [say(`A fridge sensor is ${unitOf(req).items[0].price} each, ${unitOf(req).items[0].volume?.[0]}; ${unitOf(req).say_basis}. What kind of business is it?`)] }),
        ],
      },
      {
        buyer: "A restaurant, one site. Start with 3 sensors.",
        rounds: [
          () => ({ content: [use("ia-3a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] }))] }),
          () => ({ content: [use("ia-3b", "check_fit", { lines: SMALL, sites: 1 })] }),
          () => ({ content: [use("ia-3c", "create_quote", { lines: SMALL, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null })] }),
          (req) => ({ content: [say(`That is ${quoteOf(req).totals.one_time} one time and ${quoteOf(req).totals.recurring}; ${quoteOf(req).price_logic.totals.at(-1)}. Shall I send the order form?`)] }),
        ],
      },
      {
        buyer: "And before VAT?",
        rounds: [(req) => ({ content: [say(`Before VAT it is ${quoteOf(req).vat.one_time_before_vat} one time.`)] })],
      },
    ],
  });
}, 120_000);
afterAll(async () => t?.close());

const results = (tool: string) => run.record.turns.flatMap((x) => x.results).filter((r) => r.tool === tool).map((r) => r.result as Record<string, unknown>);

describe("chat VAT settings on a list before VAT: including VAT, always mentioned", () => {
  it("every turn replied, with no figure refused; the prompt says the amounts include VAT", async () => {
    expect(run.record.turns.map((x) => x.status)).toEqual(["replied", "replied", "replied", "replied"]);
    const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, run.conversationId));
    expect(rows.some((r) => r.name === "reply_figures")).toBe(false);
    expect(run.requests[0][0].system[0]).toContain("Amounts include VAT; when you give amounts, say once that they include VAT (the result gives that part).");
    expect(run.requests[0][0].system[1]).toContain("Every amount is said including VAT; say so once with the amounts.");
  });

  it("unit prices and the catalog: the VAT added once, the tier near 12 shown, the before-VAT prices under vat", () => {
    const u = unitOf(run.requests[1][1]);
    expect(u.items[0]).toEqual({ item: "fridge sensor", per: "device", price: "₪696.20", volume: ["from 10: ₪626.58"] });
    expect(u.say_basis).toBe("these prices include VAT");
    expect(u.vat).toMatchObject({ amounts: "including VAT", rate: "18%", mention: "once with the amounts, as the part that states it says" });
    const search = results("search_catalog")[0];
    const sensor = (search.items as Record<string, unknown>[]).find((i) => i.sku === "SNS-200")!;
    expect(sensor).toMatchObject({ one_time_price: "₪696.20", volume_prices: ["one-time from 10: ₪626.58"] });
    expect(search.say_basis).toBe("these prices include VAT");
    expect((search.vat as { list_prices_before_vat: Record<string, { one_time_price: string }> }).list_prices_before_vat["SNS-200"].one_time_price).toBe("₪590.00");
    expect(run.record.turns[1].reply).toBe("A fridge sensor is ₪696.20 each, from 10: ₪626.58; these prices include VAT. What kind of business is it?");
  });

  it("check_fit and create_quote: lines and totals including VAT, the basis as the price logic's last total part", () => {
    const fit = results("check_fit")[0];
    expect((fit.lines as Record<string, unknown>[]).find((l) => l.sku === "SNS-200")).toMatchObject({ total: "₪2,088.60" });
    expect(fit.totals).toEqual({ one_time: "₪2,867.40", recurring: "₪106.20/month" });
    expect((fit.vat as { lines_before_vat: unknown[] }).lines_before_vat).toContainEqual({ sku: "SNS-200", total: "₪1,770.00" });
    const q = results("create_quote")[0];
    expect(q.totals).toEqual({ one_time: "₪2,867.40", recurring: "₪106.20/month" });
    expect(q.vat).toMatchObject({ amounts_in_totals: "including VAT", one_time_before_vat: "₪2,430.00", recurring_before_vat: "₪90.00/month" });
    expect(q.price_logic).toMatchObject({ amounts: "including VAT, the basis said once (the last part)" });
    expect(q.price_logic).toMatchObject({
      lines: ["3 × fridge sensor: ₪2,088.60", "1 × gateway: ₪778.80", "monitoring plan: ₪106.20 a month", "Installation: included"],
      unit_prices: ["each fridge sensor: ₪696.20", "each gateway: ₪778.80"],
      totals: ["the one-time total: ₪2,867.40", "the monthly total: ₪106.20 a month", "these prices include VAT"],
    });
    expect(q.next).toContain("every amount including VAT, saying so once (its last part)");
    expect(run.record.turns[3].reply).toBe("Before VAT it is ₪2,430.00 one time.");
  });

  it("the stored rows keep today's amounts and carry the including-VAT ones; the history replays the same view", async () => {
    const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, run.conversationId));
    const search = rows.find((r) => r.name === "search_catalog")!.result as Record<string, unknown>;
    expect((search.items as Record<string, unknown>[]).find((i) => i.sku === "SNS-200")!.one_time_price).toBe("₪590.00");
    expect(search.including_vat_figures).toMatchObject({ items: { "SNS-200": { one_time_price: "₪696.20" } } });
    const replayed = allResults(run.requests[3][0]);
    const again = replayed.find((r) => Array.isArray(r.items) && (r.items as { sku?: string }[]).some((i) => i.sku === "SNS-200"))!;
    expect((again.items as Record<string, unknown>[]).find((i) => i.sku === "SNS-200")!.one_time_price).toBe("₪696.20");
    expect(JSON.stringify(replayed)).not.toMatch(/including_vat_figures|before_vat_figures|volume_prices_shown/);
  });
});
