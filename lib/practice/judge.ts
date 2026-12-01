/**
 * The Simulation room's judge (lib/practice): one model call (role practice_judge) that scores a finished session
 * against the account's own playbook, output through ONE strict tool (submit_scorecard), checked in code
 * (lib/practice/scorecard.ts). A version 2 session (a recipe) is judged with the version 2 instructions, tool and
 * recipe sheet (lib/practice/recipe-prompts.ts); a version 1 session with its own, so its scorecard keeps the old shape. The overall 0-100 score is computed in code. Runs only on the person's click
 * ("End and get scorecard"); a failed score can be retried. Its usage goes on a system line of the session's
 * conversation, so lib/ai/usage.ts counts it.
 */
import { and, eq, inArray, lt, or } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, practiceSessions } from "@/db/schema";
import type { LlmClient } from "@/lib/agent/llm";
import { modelFor } from "@/lib/ai/models";
import { AiBudgetError, budgetGuarded, spendCapped } from "@/lib/ai/usage";
import { rateLimit } from "@/lib/security/rate-limit";
import { playbookQuestions, SCORECARD_TOOL } from "./prompts";
import { sessionJudge } from "./recipe-prompts";
import { parseScorecard, parseScorecardV2 } from "./scorecard";
import { loadPracticeSession, practiceLines, storePracticeLine, type LineUsage } from "./service";
import { PRACTICE_TURNS_PER_HOUR, rateKey } from "./buyer";
import { isRecipe, type PracticeScorecard } from "./types";

/** The judge needs at least this many lines from the person; fewer: no model call. */
export const MIN_SALESPERSON_MESSAGES = 2;
export const JUDGE_MAX_TOKENS = 8000;
/**
 * A "scoring" claim older than this may be taken again (the function running the judge died mid-call). The claim's
 * time is `ended_at` (set on every claim). A judge call that finishes after its claim was taken over stores its usage
 * line but does not overwrite the session.
 */
export const SCORING_STALE_MS = 3 * 60_000;

export type ScoreResult =
  | { status: "scored"; scorecard: PracticeScorecard }
  | { status: "not_found" | "too_short" | "already_scored" | "already_scoring" | "rate_limited" | "spend_cap" | "budget" | "failed" };

/**
 * Ends the session (when open) and scores it. Scoring is a claim: one conditional update moves the session to
 * "scoring" (from open, ended or score_failed, or from a "scoring" claim older than SCORING_STALE_MS); only the
 * caller whose update took it calls the judge, every other one gets `already_scoring` with no model call. Refused with no model call and no change when the person wrote fewer
 * than MIN_SALESPERSON_MESSAGES lines (`too_short`: the session stays open). Ends as `scored` with the scorecard, or
 * `score_failed` (model error, refusal, no or invalid tool input), which a later call retries.
 */
export async function scorePracticeSession(db: Db, llm: LlmClient, args: { accountId: string; sessionId: string; now?: Date }): Promise<ScoreResult> {
  const found = await loadPracticeSession(db, args.accountId, args.sessionId);
  if (!found) return { status: "not_found" };
  const { session, conversation } = found;
  if (session.status === "scored") return { status: "already_scored" };
  const now = args.now ?? new Date();
  if (session.status === "scoring" && session.endedAt && now.getTime() - session.endedAt.getTime() < SCORING_STALE_MS) return { status: "already_scoring" };
  const lines = await practiceLines(db, args.accountId, conversation.id);
  const mineCount = lines.filter((l) => l.actor === "human").length;
  if (mineCount < MIN_SALESPERSON_MESSAGES) return { status: "too_short" };
  if (!(await rateLimit(db, rateKey(args.accountId), { limit: PRACTICE_TURNS_PER_HOUR, windowSeconds: 3600 }, now)).ok) return { status: "rate_limited" };
  if (await spendCapped(db, args.accountId, now)) return { status: "spend_cap" };

  // The claim (and the end: no more lines). ended_at = now: the last end or scoring attempt, the claim's time.
  const claimedAt = now;
  const [claimed] = await db.update(practiceSessions).set({ status: "scoring", endedAt: claimedAt })
    .where(and(
      eq(practiceSessions.id, session.id), eq(practiceSessions.accountId, args.accountId),
      or(
        inArray(practiceSessions.status, ["open", "ended", "score_failed"]),
        and(eq(practiceSessions.status, "scoring"), lt(practiceSessions.endedAt, new Date(now.getTime() - SCORING_STALE_MS))),
      ),
    ))
    .returning({ id: practiceSessions.id });
  if (!claimed) return { status: "already_scoring" };
  /** Only while this call still holds the claim (a stale claim taken over is not overwritten). */
  const mine = and(eq(practiceSessions.id, session.id), eq(practiceSessions.accountId, args.accountId), eq(practiceSessions.status, "scoring"), eq(practiceSessions.endedAt, claimedAt));
  const [version] = await db.select({ playbook: agentVersions.playbook }).from(agentVersions)
    .where(and(eq(agentVersions.id, conversation.agentVersionId), eq(agentVersions.accountId, args.accountId)));
  const fail = async (body: string, usage?: LineUsage) => {
    await storePracticeLine(db, { accountId: args.accountId, conversationId: conversation.id, actor: "system", body, language: "en", ...(usage ? { usage } : {}) });
    await db.update(practiceSessions).set({ status: "score_failed" }).where(mine);
  };
  if (!version) {
    await fail("The scorecard could not be written: the agent version is gone.");
    return { status: "failed" };
  }

  const model = modelFor("practice_judge");
  const usage: LineUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, model };
  const spent = () => (usage.inputTokens || usage.outputTokens ? usage : undefined);
  const salespersonMessages = mineCount;
  try {
    // The session's own version: a version 2 recipe gets the v2 instructions, tool and recipe sheet; a version 1 persona its own.
    const judge = sessionJudge({ playbook: version.playbook, persona: session.persona, lines, language: session.language });
    const res = await budgetGuarded(db, llm).create({
      model, effort: "medium", maxTokens: JUDGE_MAX_TOKENS,
      system: [judge.system, ""], tools: [judge.tool],
      messages: [{ role: "user", content: judge.input }],
    });
    usage.inputTokens = res.usage.inputTokens;
    usage.outputTokens = res.usage.outputTokens;
    usage.cacheReadTokens = res.usage.cacheReadTokens;
    usage.cacheWriteTokens = res.usage.cacheWriteTokens ?? 0;
    usage.model = res.model;
    const call = res.stopReason === "refusal" ? null : res.content.find((b) => b.type === "tool_use" && b.name === SCORECARD_TOOL) as { input: unknown } | undefined;
    if (!call) {
      await fail(`The scorecard could not be written (${res.stopReason === "refusal" ? "the model declined" : "no scorecard in the reply"}). Try again.`, spent());
      return { status: "failed" };
    }
    const ctx = { salespersonMessages, questions: playbookQuestions(version.playbook) };
    const parsed = isRecipe(session.persona)
      ? parseScorecardV2(call.input, { ...ctx, pool: session.persona.objections.pool })
      : parseScorecard(call.input, ctx);
    if (!parsed.ok) {
      console.error("[practice] invalid scorecard:", parsed.error);
      await fail(`The scorecard could not be written (invalid scorecard: ${parsed.error}). Try again.`, spent());
      return { status: "failed" };
    }
    const scorecard: PracticeScorecard = { ...parsed.value, model: res.model };
    await storePracticeLine(db, { accountId: args.accountId, conversationId: conversation.id, actor: "system", body: "Scorecard written.", language: "en", usage });
    await db.update(practiceSessions).set({ status: "scored", scorecard, scoredAt: new Date() }).where(mine);
    return { status: "scored", scorecard };
  } catch (e) {
    if (e instanceof AiBudgetError) {
      await fail("The scorecard was not written: the platform's monthly AI budget is used up.");
      return { status: "budget" };
    }
    console.error("[practice] judge failed", e);
    await fail("The scorecard could not be written (model error). Try again.", spent());
    return { status: "failed" };
  }
}
