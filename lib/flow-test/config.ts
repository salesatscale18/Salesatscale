/**
 * "Test this agent" (flow test, T1): the switch, the limits and the thresholds, in one place. Pure.
 */

/**
 * The feature switch (server side, OFF by default): FLOW_TEST_ENABLED=1 shows "Test this agent" and lets admins
 * start runs. Off, nothing shows and the routes answer 404, so nothing reaches production until the owner says go.
 */
export function flowTestEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_TEST_ENABLED?.trim() === "1";
}

/**
 * THE estimate per test chat, in USD micros. A placeholder from the design's typical figure (Sonnet agent, about 9
 * buyer messages, Haiku buyer): $0.30 per chat. TODO: replace with a value measured from one approved run
 * (messages.usage of a real test chat), as the design asks before the estimate is relied on.
 */
export const ESTIMATE_PER_CHAT_MICROS = 300_000;
/** The design's "high" per chat (twice the typical): the runner's hard stop is built from it. */
export const HIGH_PER_CHAT_MICROS = ESTIMATE_PER_CHAT_MICROS * 2;

/** Most buyer messages in one test chat. */
export const TURN_CAP = 12;
/** Test chats played at the same time. */
export const CONCURRENCY = 3;
/** The run ends its open chats ("ran out of time") after this long: inside the 800-second function. */
export const RUN_DEADLINE_MS = 11 * 60 * 1000;
/** A run still queued or running after this long stopped (the function ended): shown as failed. */
export const STALE_RUN_MS = 15 * 60 * 1000;
/** Runs per account per hour (each one spends real model money). */
export const RUNS_PER_HOUR = 6;

/** Thresholds of the checks (design section J1 item 5: guesses, to tune after the first approved runs). */
export const THRESHOLDS = {
  /** Understand may take the seller's question budget plus this many agent replies before it counts as stuck. */
  understandExtra: 2,
  /** Other steps: this many agent replies in a row. */
  otherStep: 4,
  /** A reply over this many words is long (chat only). */
  longReplyWords: 60,
  /** A reply with this many question marks or more is mentioned (a Suggestion; one or two connected questions are fine). */
  manyQuestions: 3,
} as const;

/** Changes when a check changes, so older results read as out of date. */
export const CHECKS_VERSION = "t1.2";

/** The scenario value of a flow-test chat: "flow:<run id>:<case id>". */
export const FLOW_SCENARIO_PREFIX = "flow:";
export const flowScenario = (runId: string, caseId: string) => `${FLOW_SCENARIO_PREFIX}${runId}:${caseId}`;
export function parseFlowScenario(s: string | null | undefined): { runId: string; caseId: string } | null {
  if (!s?.startsWith(FLOW_SCENARIO_PREFIX)) return null;
  const [runId, caseId] = s.slice(FLOW_SCENARIO_PREFIX.length).split(":");
  return runId && caseId ? { runId, caseId } : null;
}

/** The estimate for a run of `chats` test chats, in USD micros. */
export const estimateMicros = (chats: number) => chats * ESTIMATE_PER_CHAT_MICROS;
/** The runner's hard stop: the high figure for every chat and one second try of each. */
export const hardStopMicros = (chats: number) => chats * 2 * HIGH_PER_CHAT_MICROS;
