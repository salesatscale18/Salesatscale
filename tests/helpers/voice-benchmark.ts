/**
 * Voice benchmark conversations (docs/BENCHMARKS.md; the channel-neutral part is tests/helpers/benchmark.ts): each
 * scenario is a scripted buyer and a scripted model tool-call sequence, run through the REAL engine and the REAL tools
 * on the Polar demo seed (tests/helpers/voice-parity.ts: the guarded engine, PGlite, a fake realtime model that records
 * everything the engine sends it). No paid call: the fake model never reaches a provider.
 *
 * A step is what the buyer says, what the agent says, or a tool the model calls (its arguments may be computed from
 * earlier answers, e.g. the quote number). The record of a run is what the baseline keeps: the instructions' size and
 * hash, the opener, the ordered tool calls, every tool answer (masked), the stage path, the spoken parts (`say`) and
 * the engine's language and instruction switches.
 */
import { eq } from "drizzle-orm";
import { contractView } from "@/lib/voice/scripted-realtime";
import { voiceSessions, type User } from "@/db/schema";
import type { TestDb } from "./db";
import { instructionsPrint, maskValue } from "./benchmark";
import { bareLog, parityCall, parityConversation } from "./voice-parity";

/** What a step's computed arguments can read: earlier answers, as a script reads them (facts at the top level). */
export type BenchCtx = {
  /** The latest answer of a tool (contractView), or undefined. */
  last(name: string): Record<string, unknown> | undefined;
  /** The latest quote number ("Q-1042") create_quote returned; "" when none. */
  quote(): string;
};

export type VoiceBenchStep =
  | { buyer: string }
  | { agent: string }
  | { tool: string; args: Record<string, unknown> | ((ctx: BenchCtx) => Record<string, unknown>) };

export type VoiceBenchScenario = {
  id: string;
  /** What the scenario covers, one line (kept in the baseline next to its record). */
  title: string;
  language: string;
  steps: VoiceBenchStep[];
};

/** One tool answer as the baseline keeps it (masked). */
export type BenchAnswer = { tool: string; answer: unknown };

export type VoiceBenchRecord = {
  title: string;
  language: string;
  instructions: { chars: number; sha256: string };
  /** The opener the engine asked for (its first response request). */
  opener: { chars: number; sha256: string };
  /** The tools in the order the model called them. */
  calls: string[];
  answers: BenchAnswer[];
  /** The call's stage: the instructions' first, then after each tool, consecutive repeats once ("1 Open" → "2 Understand" → …). */
  stages: string[];
  /**
   * What a result asked to be said: its parts in order (`say.parts`) or its exact words (`say.exact`); a quote or offer
   * presented by the text (15 Dec 2026): its figures (`say.lines`, `say.unit_prices`, `say.totals`) and the text it
   * follows (`present_price.how`).
   */
  say: { tool: string; parts?: unknown[]; exact?: unknown; lines?: unknown[]; unit_prices?: unknown[]; totals?: unknown[]; how?: unknown }[];
  /** The engine's own lines on the instructions and the language (lean, language lock, languages). */
  switches: string[];
  /** How the call stood when the script ended, before the test hangs up: its status and end reason. */
  ended: { status: string; reason: string | null };
};

/** The raw run next to its record, for a test's own checks on top of the baseline. */
export type VoiceBenchRun = { record: VoiceBenchRecord; raw: { tool: string; answer: Record<string, unknown> | null }[]; logs: string[] };

const STAGE = /## Stage now: ([^\n]+)|^unchanged: ([^\n]+)$/gm;

/** The stage titles a value names, in order ("## Stage now: 4 Quote and close", "unchanged: 4 Quote and close"). */
export function stagesIn(v: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (typeof x === "string") for (const m of x.matchAll(STAGE)) out.push((m[1] ?? m[2]).trim());
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  walk(v);
  return out;
}

/** The engine's log lines the record keeps: what instructions ran and the language rules. */
const SWITCH_LOG = /^(instructions: |language lock:|languages:|sales settings:)/;

const GEMINI = "google/gemini-3.8-live";

/** Runs one scenario as a buyer call on `versionId` and returns its record. */
export async function runVoiceBenchmark(db: TestDb, acc: string, by: User, versionId: string, s: VoiceBenchScenario, modelId = GEMINI): Promise<VoiceBenchRun> {
  const conv = await parityConversation(db, acc, by, { versionId, language: s.language, buyer: true });
  const c = await parityCall(db, conv.sessionId, modelId, "scripted");
  const raw: { tool: string; answer: Record<string, unknown> | null }[] = [];
  const ctx: BenchCtx = {
    last: (name) => {
      const r = raw.filter((x) => x.tool === name).at(-1)?.answer;
      return r ? contractView(r) : undefined;
    },
    quote: () => {
      const q = ctx.last("create_quote");
      return String(q?.quote ?? "").split(" ")[0];
    },
  };
  for (const step of s.steps) {
    if ("buyer" in step) await c.buyerSays(step.buyer);
    else if ("agent" in step) await c.agentSays(step.agent);
    else {
      const args = typeof step.args === "function" ? (step.args as (x: BenchCtx) => unknown)(ctx) : step.args;
      // No answer (null): the call had ended, or the tool sends none.
      raw.push({ tool: step.tool, answer: (await c.tool(step.tool, args)) ?? null });
    }
  }
  const conn = c.model.conns[0];
  const stages: string[] = [];
  for (const v of [conn.cfg.instructions, ...raw.map((r) => r.answer)]) for (const st of stagesIn(v)) if (stages.at(-1) !== st) stages.push(st);
  const say = raw.flatMap((r) => {
    const v = r.answer?.say as Record<string, unknown> | undefined;
    if (!v || typeof v !== "object") return [];
    const how = (r.answer?.present_price as { how?: unknown } | undefined)?.how;
    const groups = Object.fromEntries((["lines", "unit_prices", "totals"] as const).filter((k) => Array.isArray(v[k])).map((k) => [k, maskValue(v[k])]));
    return [{
      tool: r.tool, ...(Array.isArray(v.parts) ? { parts: maskValue(v.parts) } : {}), ...(v.exact !== undefined ? { exact: maskValue(v.exact) } : {}),
      ...groups, ...(how !== undefined ? { how } : {}),
    }];
  });
  const logs = c.logs.map(bareLog);
  const [row] = await db.select({ status: voiceSessions.status, reason: voiceSessions.endReason }).from(voiceSessions).where(eq(voiceSessions.id, conv.sessionId));
  const record: VoiceBenchRecord = {
    title: s.title,
    language: s.language,
    instructions: instructionsPrint(String(conn.cfg.instructions)),
    opener: instructionsPrint(String(conn.responses[0] ?? "")),
    calls: raw.map((r) => r.tool),
    answers: raw.map((r) => ({ tool: r.tool, answer: maskValue(r.answer) })),
    stages,
    say,
    switches: logs.filter((l) => SWITCH_LOG.test(l)).map((l) => l.replace(/ in \d+ms/, " in <ms>")),
    ended: { status: row.status, reason: row.reason ?? null },
  };
  await c.end();
  return { record, raw, logs };
}
