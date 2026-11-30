/**
 * The practice buyers eval end to end with a scripted model (ScriptedPipelineLlm; no API is called): the fixture
 * company seeded on PGlite with its sources and sections, the request built as stage 2's (system, cached corpus,
 * the pipeline's tools plus propose_buyers, the instruction and data), a canned tool input checked against the real
 * corpus, the buyer prompts and the files written.
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { knowledgeFacts, sourceSections, sources, users } from "@/db/schema";
import { ScriptedPipelineLlm, type PipelineRequest } from "@/lib/pipeline/llm";
import { SYSTEM_PROMPT } from "@/lib/pipeline/prompts/system";
import { BUYERS_INSTRUCTION } from "@/lib/practice/buyers-stage";
import { createTestDb, type TestDb } from "../helpers/db";

vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));

const { buildBuyersRun, estimateBuyersRun, runBuyersEval, seedFixtureAccount, writeEvalOutput } = await import("../../scripts/eval-practice-buyers/eval");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let accountId = "";
let names: string[] = [];

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  const [admin] = await db.insert(users).values({ clerkId: "ev", email: "ev@x.test", firstName: "Ev", role: "super_admin" }).returning();
  ({ accountId, names } = await seedFixtureAccount(db, admin));
});
afterAll(async () => tdb.close());

/** A source id in the corpus, by the start of its title. */
const sourceId = (corpus: string, title: string) => new RegExp(`<source id="([^"]+)" kind="[a-z]+" title="${title}`).exec(corpus)![1];

/** The canned answer: five proposals (one with a name from the corpus, one without evidence) on the real corpus. */
function canned(req: PipelineRequest) {
  const clinic = sourceId(req.corpus, "Discovery call: physiotherapy");
  const salon = sourceId(req.corpus, "Trial follow-up: hair salon");
  const shop = sourceId(req.corpus, "First call: repair workshop");
  const site = sourceId(req.corpus, "clearline.example");
  const b = (over: Record<string, unknown>) => ({
    who: "You manage a practice with two locations and seven practitioners. You decide with the owner.",
    situation: "Customers book by phone; you looked because of no-shows.",
    answers: [{ key: "locations", answer: "2" }, { key: "staff", answer: "7" }, { key: "company_name", answer: "never" }],
    attitude: "Open and quick.", concern: { says: "", behind: "", settles: "", when: "" },
    good_outcome: "order", difficulty: "easy", plays: ["need", "value"], heard_in: 1,
    title: "Ready to buy", description: "Understand the need, make a clear offer, close.",
    evidence: [{ source_id: clinic, locator: "00:50", quote: "about one in nine appointments was a no-show" }],
    ...over,
  });
  return {
    tool: {
      name: "propose_buyers",
      input: {
        buyers: [
          b({}),
          b({
            title: "Says it is too expensive", difficulty: "medium", good_outcome: "meeting", plays: ["too_expensive", "value"],
            concern: { says: "It is too expensive for a business my size", behind: "fears deposits will upset regulars", settles: "deposits only for long and new bookings", when: "when the price comes up" },
            evidence: [{ source_id: salon, locator: "00:59", quote: "It is too expensive for a salon my size." }],
          }),
          b({
            title: "Not now, burned before", difficulty: "hard", good_outcome: "follow_up", plays: ["not_now", "tried_failed", "someone_else_decides"],
            concern: { says: "Now is not a good time", behind: "an earlier system failed", settles: "a simple tool and a set time after the season", when: "early" },
            evidence: [{ source_id: shop, locator: "01:49", quote: "Tyre season starts in three weeks" }],
          }),
          b({ title: "Names a customer", who: "You run Kessler Auto, two workshops." }),
          b({ title: "No evidence", evidence: [{ source_id: site, locator: "/", quote: "words that are not there" }] }),
        ],
      },
    },
  };
}

describe("the eval with a scripted model", () => {
  it("seeds the fixture company with sources, sections, facts, playbook and catalog", async () => {
    const rows = await db.select({ kind: sources.kind, title: sources.title, status: sources.status }).from(sources).where(eq(sources.accountId, accountId));
    expect(rows.map((r) => r.kind).sort()).toEqual(["call", "call", "call", "file", "file", "website"]);
    expect(rows.every((r) => r.status === "ready")).toBe(true);
    const secs = await db.select({ locator: sourceSections.locator }).from(sourceSections).where(eq(sourceSections.accountId, accountId));
    expect(secs.map((s) => s.locator)).toEqual(expect.arrayContaining(["/", "/how-it-works", "/customers", "00:50", "00:59", "01:49", "Text reminders"]));
    expect(await db.select().from(knowledgeFacts).where(eq(knowledgeFacts.accountId, accountId))).toHaveLength(8);
  });

  it("one request shaped as stage 2's; the output checked; buyers, prompts and the report written", async () => {
    const run = await buildBuyersRun(db, accountId, { names });
    expect(run.fieldKeys).toEqual(["locations", "staff", "booking_today", "no_shows", "decides"]);
    expect(run.names).toEqual(expect.arrayContaining(["Marta", "Kessler Auto"]));
    const llm = new ScriptedPipelineLlm([(req) => canned(req)]);
    const result = await runBuyersEval(llm, run);
    expect(llm.requests).toHaveLength(1);
    const body = llm.bodies[0];
    expect(body.system).toEqual([{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }]);
    expect(body.tools?.map((t) => (t as { name: string }).name)).toEqual(["record_facts", "record_playbook", "propose_buyers"]);
    expect(body.output_config).toEqual({ effort: "medium" });
    const content = body.messages[0].content as { type: string; text?: string; cache_control?: unknown }[];
    expect(content[0]).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } });
    expect(content[0].text!.startsWith("<corpus>\n<source id=")).toBe(true);
    expect(content[1].text!.startsWith(`${BUYERS_INSTRUCTION}\n\n<data>\n`)).toBe(true);
    // No price reaches the stage's data (the catalog is in plain words; the price list is only in the corpus).
    expect(content[1].text).not.toMatch(/\$|dollars/);

    expect(result.error).toBeNull();
    expect(result.parsed?.buyers.map((x) => x.title)).toEqual(["Ready to buy", "Says it is too expensive", "Not now, burned before"]);
    expect(result.parsed?.dropped).toEqual([
      { index: 3, title: "Names a customer", reason: "names someone from the corpus (Kessler Auto)" },
      { index: 4, title: "No evidence", reason: "no evidence found in the corpus" },
    ]);
    expect(result.parsed?.buyers[0].answers).toEqual({ locations: "2", staff: "7" });
    expect(result.rows).toHaveLength(3);
    expect(result.rows.every((r) => r.origin === "analysis")).toBe(true);
    expect(new Set(result.rows.map((r) => r.name)).size).toBe(3);
    expect(result.prompts[0]).toContain(`Your name is ${result.rows[0].name}. You manage a practice with two locations`);
    expect(result.prompts[0]).toContain("- Number of locations: 2\n");
    expect(result.prompts[0]).toContain("- How they book today: not written down;");
    expect(result.prompts[1]).toContain("It is too expensive for a business my size. When the price comes up.");
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 });

    const dir = mkdtempSync(join(tmpdir(), "eval-buyers-test-"));
    const files = writeEvalOutput(dir, result, estimateBuyersRun(run.request), "fixture");
    expect(files).toHaveLength(7);
    expect(readdirSync(dir).sort()).toEqual(["buyers.json", "prompts", "raw-tool-input.json", "report.md", "usage.json"]);
    expect(readdirSync(join(dir, "prompts"))).toHaveLength(3);
    const report = readFileSync(join(dir, "report.md"), "utf8");
    expect(report).toContain("**3 buyers passed the checks.**");
    expect(report).toMatch(/\| 2 \| [A-Z][a-z]+ \| Says it is too expensive \| medium \| meeting \| too_expensive, value \| 1 \| 2 \| 1 \|/);
    expect(JSON.parse(readFileSync(join(dir, "raw-tool-input.json"), "utf8")).buyers).toHaveLength(5);
  });

  it("no tool call: reported as a failure, nothing kept", async () => {
    const run = await buildBuyersRun(db, accountId, { names });
    const result = await runBuyersEval(new ScriptedPipelineLlm([() => ({ tool: null, stopReason: "end_turn" })]), run);
    expect(result.error).toBe("The model did not call propose_buyers (stop reason end_turn).");
    expect(result.rows).toEqual([]);
  });
});
