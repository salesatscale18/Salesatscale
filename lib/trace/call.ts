/**
 * The trace of a realtime call (monitoring design §6, "Interface for WP5"): the voice engine builds one per call and
 * writes one record per stored agent line. Not called from any voice file yet (WP5, Voice-owned, wires it in).
 *
 *   const trace = newCallTrace(db, { accountId, conversationId, sessionId, isTest, version, model, traceKeepDays });
 *   trace.instructions(text, { promptCode });           // where the instructions are built
 *   trace.opening({ continuing, expected, language });  // at the welcome prompt
 *   trace.guard(code, detail?);                         // beside the existing guard log lines (codes and lengths, never words)
 *   trace.row(messageId, { step, tools });              // after the line's message is stored: returns nothing, never awaited
 *   trace.addTools(messageId, tools);                   // the late-tools branch: tools that belong to an earlier line
 *
 * `row` and `addTools` are fire-and-forget for the engine: they return void at once and the write runs off the call's
 * path (lib/trace/defer.ts: the host's waitUntil when there is one, else it simply runs on). They never throw and never
 * reject; a failure logs, and the line stays as stored. Tests use `rowSettled` / `addToolsSettled`, the same work
 * awaited, which resolve true when written.
 *
 * `model`: the realtime model the call runs on (required: the version's chat model is not the call's model).
 * Nothing here changes the instructions, the welcome prompt or any tool result.
 *
 * Guards and the opening belong to the line `row` is called for: `row` takes them synchronously, before anything is
 * written, so a `row` started while another one is still writing does not share them. When a write fails they are
 * dropped with that line (its record is lost; the log says how many guards went with it), never carried to the next.
 * `guard` keeps codes and lengths only, never words: `code` and a string `detail` must match GUARD_CODE (lowercase
 * letters, digits and _ . : -, at most 64 characters); a `detail` number is kept as its digits; anything else is dropped.
 * `guard` is synchronous and light (one small object per guard; it logs only when it drops a code).
 *
 * `addTools` merges what the late tools show (their tool guards, knowledge lookups, the objection saved, the cards
 * given) into the stored record of `messageId`. It waits for that line's own `row` write when one is still running
 * in this trace. A message without a record is left alone (logged).
 */
import type { Db } from "@/db/types";
import { buildId, buildTurnRecord, cardsOf, guardsOf, knowledgeOf, objectionOf, type TraceCall, type TraceVersion } from "./build";
import { deferTrace, hostWaitUntil, type WaitUntil } from "./defer";
import { resolveTraceKeepDays } from "./retention";
import { turnRecordOf, updateTurnRecord, writeTurnRecord, type TraceRecorder } from "./store";
import type { TurnGuard, TurnRecord, TurnStep } from "./types";

export type CallTraceInit = {
  accountId: string;
  conversationId: string;
  /** The voice session the lines belong to. */
  sessionId: string | null;
  isTest: boolean;
  /** The version the call runs on (its voice settings are part of the playbook hash on calls). */
  version: TraceVersion;
  /** The realtime model the call runs on (the record's model.id unless a row names its own). */
  model: string;
  /** The account's setting (seller_accounts.trace_keep_days); null = the default. */
  traceKeepDays?: number | null;
  /** Tests: the build id, the writer and the host's waitUntil (undefined: the host's; null: none, the write just runs). */
  build?: string;
  recorder?: TraceRecorder;
  waitUntil?: WaitUntil | null;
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
  guard(code: string, detail?: number | string): void;
  /** Fire-and-forget: the line's record is written off the call's path. Never throws. */
  row(messageId: string, r?: CallRow): void;
  /** Fire-and-forget: tools that belong to an already written line are merged into its record. Never throws. */
  addTools(messageId: string, tools: readonly TraceCall[]): void;
  /** Tests: `row`, awaited; true when written. */
  rowSettled(messageId: string, r?: CallRow): Promise<boolean>;
  /** Tests: `addTools`, awaited; true when the record was updated. */
  addToolsSettled(messageId: string, tools: readonly TraceCall[]): Promise<boolean>;
};

/** What a guard's code and string detail may be: an enum-like code, never words. */
export const GUARD_CODE = /^[a-z0-9_.:-]{1,64}$/;

/** A guard's detail as kept: a finite number as its digits, a GUARD_CODE string; anything else is dropped (undefined). */
export function guardDetailOf(detail: unknown): string | undefined {
  if (typeof detail === "number") return Number.isFinite(detail) ? String(detail) : undefined;
  if (typeof detail === "string" && GUARD_CODE.test(detail)) return detail;
  return undefined;
}

/**
 * A stored record with late tools merged in (pure): their tool guards and knowledge lookups are added, the objection
 * they saved replaces the record's (the last one saved wins, as in a turn), and the cards they gave are added.
 * The record's own voice guards, opening, step and model stay as they are.
 */
export function withLateTools(record: TurnRecord, tools: readonly TraceCall[], playbook: TraceVersion["playbook"]): TurnRecord {
  if (!tools.length) return record;
  const objection = objectionOf(tools);
  return {
    ...record,
    parts: { ...record.parts, cards: [...record.parts.cards, ...cardsOf(tools, playbook)] },
    objection: objection ?? record.objection,
    knowledge: [...record.knowledge, ...knowledgeOf(tools)],
    guards: [...record.guards, ...guardsOf(tools)],
  };
}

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
  // The write still running for a line (its row, then any addTools): addTools waits for it. Removed once settled.
  const inFlight = new Map<string, Promise<boolean>>();
  const hostHook = () => (init.waitUntil === undefined ? hostWaitUntil() : init.waitUntil);

  /** Chains `work` after the line's running write and tracks it; never rejects. */
  const track = (messageId: string, work: () => Promise<boolean>): Promise<boolean> => {
    const before = inFlight.get(messageId);
    const p = (before ? before.then(work, work) : work()).catch(() => false);
    inFlight.set(messageId, p);
    void p.then(() => { if (inFlight.get(messageId) === p) inFlight.delete(messageId); });
    return p;
  };

  /** Takes the line's guards, opening and inputs now (synchronously) and returns the write to run. */
  const lineWork = (messageId: string, r: CallRow): (() => Promise<boolean>) => {
    // This line's guards and opening, taken now: an overlapping row() or the next line gets its own.
    const lineGuards = guards;
    guards = [];
    const lineOpening = openingUsed ? null : opening;
    if (opening) openingUsed = true;
    // The inputs as they are now: the engine may change its own arrays after this returns.
    const lineInstructions = instructions;
    const linePromptCode = promptCode;
    const tools = r.tools ? [...r.tools] : [];
    const step = r.step ?? null;
    const model = r.model ? { id: r.model.id, tokens: r.model.tokens ?? null } : null;
    const ms = r.ms ?? null;
    return async () => {
      try {
        const built = buildTurnRecord({
          kind: "reply", channel: "call", version: init.version, promptCode: linePromptCode, build, instructions: lineInstructions,
          step, calls: tools, opening: lineOpening,
          usage: model?.tokens ? { model: model.id ?? init.model, inputTokens: model.tokens.in, outputTokens: model.tokens.out, cacheReadTokens: model.tokens.cacheRead, cacheWriteTokens: model.tokens.cacheWrite } : null,
          ms,
        });
        built.record.guards.push(...lineGuards);
        built.record.model.id = model?.id ?? init.model;
        const texts = built.texts.filter((t) => !written.has(t.hash));
        await write(db, {
          messageId, accountId: init.accountId, conversationId: init.conversationId, voiceSessionId: init.sessionId, isTest: init.isTest,
          record: built.record, heavy: null, heavyKeepDays: keepDays, texts,
        });
        for (const t of texts) written.add(t.hash);
        return true;
      } catch (e) {
        console.error(`[trace] call line not recorded (${lineGuards.length} guard(s)${lineOpening ? " and the opening" : ""} dropped with it)`, e instanceof Error ? e.name : "error");
        return false;
      }
    };
  };

  const toolsWork = (messageId: string, tools: readonly TraceCall[]): (() => Promise<boolean>) => {
    const late = [...tools];
    return async () => {
      try {
        if (!late.length) return true;
        const record = await turnRecordOf(db, init.accountId, messageId);
        if (!record) {
          console.warn("[trace] late tools not recorded: the line has no record");
          return false;
        }
        await updateTurnRecord(db, init.accountId, messageId, withLateTools(record, late, init.version.playbook));
        return true;
      } catch (e) {
        console.error("[trace] late tools not recorded", e instanceof Error ? e.name : "error");
        return false;
      }
    };
  };

  /** Runs a tracked write off the call's path; returns nothing and never rejects. */
  const fireAndForget = (messageId: string, work: () => Promise<boolean>): void => {
    try {
      void deferTrace(() => track(messageId, work), hostHook(), "call line");
    } catch (e) {
      console.error("[trace] call line not recorded", e instanceof Error ? e.name : "error");
    }
  };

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
      if (typeof code !== "string" || !GUARD_CODE.test(code)) {
        console.warn("[trace] call guard dropped: not a code");
        return;
      }
      const d = guardDetailOf(detail);
      const g: TurnGuard = { kind: "voice", code };
      if (d !== undefined) g.detail = d;
      guards.push(g);
    },
    row(messageId, r = {}) {
      fireAndForget(messageId, lineWork(messageId, r));
    },
    addTools(messageId, tools) {
      fireAndForget(messageId, toolsWork(messageId, tools));
    },
    rowSettled(messageId, r = {}) {
      return track(messageId, lineWork(messageId, r));
    },
    addToolsSettled(messageId, tools) {
      return track(messageId, toolsWork(messageId, tools));
    },
  };
}
