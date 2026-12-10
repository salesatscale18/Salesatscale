/**
 * The trace of a realtime call (monitoring design §6, "Interface for WP5"): the voice engine builds one per call and
 * writes one record per stored agent line. Not called from any voice file yet (WP5, Voice-owned, wires it in).
 *
 *   const trace = newCallTrace(db, { accountId, conversationId, sessionId, isTest, version, traceKeepDays });
 *   trace.instructions(text, { promptCode });           // where the instructions are built
 *   trace.opening({ continuing, expected, language });  // at the welcome prompt
 *   trace.guard(code, detail?);                         // beside the existing guard log lines (codes and lengths, never words)
 *   await trace.row(messageId, { step, tools });        // after the line's message is stored
 *
 * `row` writes after the line is stored, never inside its atomic write: a trace failure logs and returns false, and
 * the line stays as stored. Nothing here changes the instructions, the welcome prompt or any tool result.
 */
import type { Db } from "@/db/types";
import { buildId, buildTurnRecord, type TraceCall, type TraceVersion } from "./build";
import { resolveTraceKeepDays } from "./retention";
import { writeTurnRecord, type TraceRecorder } from "./store";
import type { TurnGuard, TurnRecord, TurnStep } from "./types";

export type CallTraceInit = {
  accountId: string;
  conversationId: string;
  /** The voice session the lines belong to. */
  sessionId: string | null;
  isTest: boolean;
  /** The version the call runs on (its voice settings are part of the playbook hash on calls). */
  version: TraceVersion;
  /** The account's setting (seller_accounts.trace_keep_days); null = the default. */
  traceKeepDays?: number | null;
  /** Tests: the build id and the writer. */
  build?: string;
  recorder?: TraceRecorder;
};

export type CallRow = {
  step?: TurnStep | null;
  tools?: readonly TraceCall[];
  model?: { id?: string; tokens?: { in: number; out: number; cacheRead: number; cacheWrite: number } | null };
  ms?: TurnRecord["ms"];
};

export type CallTrace = {
  instructions(text: string, o: { promptCode: string }): void;
  opening(o: { continuing: boolean; expected?: string | null; language?: string | null }): void;
  guard(code: string, detail?: string): void;
  row(messageId: string, r?: CallRow): Promise<boolean>;
};

export function newCallTrace(db: Db, init: CallTraceInit): CallTrace {
  const write = init.recorder ?? writeTurnRecord;
  const keepDays = resolveTraceKeepDays(init.traceKeepDays);
  const build = init.build ?? buildId();
  let instructions: string | null = null;
  let promptCode = "call";
  let opening: TurnRecord["parts"]["opening"] = null;
  let openingUsed = false;
  let guards: TurnGuard[] = [];
  // Full texts already written for this call: not sent again with every line.
  const written = new Set<string>();

  return {
    instructions(text, o) {
      instructions = text;
      promptCode = o.promptCode;
    },
    opening(o) {
      opening = o.continuing
        ? { source: "continuing", ...(o.language ? { language: o.language } : {}) }
        : { source: "welcome_prompt", ...(o.expected ? { expected: o.expected } : {}), ...(o.language ? { language: o.language } : {}) };
    },
    guard(code, detail) {
      guards.push({ kind: "voice", code, ...(detail ? { detail } : {}) });
    },
    async row(messageId, r = {}) {
      try {
        const built = buildTurnRecord({
          kind: "reply", channel: "call", version: init.version, promptCode, build, instructions,
          step: r.step ?? null, calls: r.tools ?? [], opening: openingUsed ? null : opening,
          usage: r.model?.tokens ? { model: r.model.id ?? init.version.model, inputTokens: r.model.tokens.in, outputTokens: r.model.tokens.out, cacheReadTokens: r.model.tokens.cacheRead, cacheWriteTokens: r.model.tokens.cacheWrite } : null,
          ms: r.ms ?? null,
        });
        built.record.guards.push(...guards);
        if (r.model?.id) built.record.model.id = r.model.id;
        const texts = built.texts.filter((t) => !written.has(t.hash));
        await write(db, {
          messageId, accountId: init.accountId, conversationId: init.conversationId, voiceSessionId: init.sessionId, isTest: init.isTest,
          record: built.record, heavy: null, heavyKeepDays: keepDays, texts,
        });
        for (const t of texts) written.add(t.hash);
        if (opening) openingUsed = true;
        guards = [];
        return true;
      } catch (e) {
        console.error("[trace] call line not recorded", e instanceof Error ? e.name : "error");
        return false;
      }
    },
  };
}
