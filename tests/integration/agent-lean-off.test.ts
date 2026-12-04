/**
 * With AGENT_PROMPT_V2_CHAT off (and on every chat that is not a V2-marked test chat), every chat request the model
 * gets (system prompt, per-turn context, tool list, history, every tool result) is byte-identical to before the lean
 * agent: the snapshot was recorded from main before any V2 code existed (commit "lean agent: OFF identity snapshot"),
 * over the five measurement scenarios (tests/helpers/agent-lean.ts). Ids, timestamps, dates and clock times are
 * normalized; nothing else is. ScriptedLlm only: no model call.
 * Re-recorded on 4 Dec 2026 (chat lean, owner-approved): the default "Too expensive" card's moves 2 and 4 (value case
 * first) changed the stable prompt of every request and the open-objection card in the per-turn context of
 * price-objection-offer turns 4-5; the tools and every message stayed identical.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { startTestLabChat } from "@/lib/chat/start";
import { createTestDb, type TestDb } from "../helpers/db";
import { normalizedRequest, runScenario, SCENARIOS, seedLeanAccount } from "../helpers/agent-lean";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: userId }] = await db.insert(users).values({ clerkId: "lean-off", email: "lean-off@x.test", firstName: "Lea", role: "super_admin" }).returning();
});
afterAll(async () => t.close());

describe("chat requests with the V2 switch off are unchanged", () => {
  for (const s of SCENARIOS) {
    it(`${s.id}: every request matches the recorded one`, async () => {
      const acc = await seedLeanAccount(db, userId, `Off${s.id.replace(/[^a-z]/g, "")}`);
      const run = await runScenario(db, acc, s, false, async () => (await startTestLabChat(db, acc, userId, { language: "en" }))!);
      expect(run.turns.map((x) => x.status)).toEqual(s.turns.map(() => "replied"));
      // One SHA-256 per request (the full requests are ~4 MB): any changed byte changes its hash.
      const hash = (r: Parameters<typeof normalizedRequest>[0]) => createHash("sha256").update(JSON.stringify(normalizedRequest(r))).digest("hex");
      expect(run.turns.map((x) => ({ buyer: x.buyer, reply: x.text.replace(/https?:\/\/\S+/g, "<url>"), requests: x.requests.map(hash) }))).toMatchSnapshot();
      // The parts each request is made of, hashed on their own, so a failure says which one changed.
      const parts = run.turns.flatMap((x) => x.requests.map((r) => {
        const n = normalizedRequest(r) as { system: string[]; tools: unknown; messages: unknown[] };
        const h = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
        return { stable: h(n.system[0]), turn: h(n.system[1]), tools: h(n.tools), lastMessage: h(n.messages.at(-1)) };
      }));
      expect(parts).toMatchSnapshot();
    });
  }
});
