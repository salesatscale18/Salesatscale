/**
 * "Test this agent" (T1, design section G): questions the agent could not answer in a flow-test chat stay out of
 * Knowledge's list until the admin chooses to answer one from the report ("Add the answer" releases it). Only the
 * database schema is imported here, so lib/agent/service.ts can use it without a cycle.
 */
import { and, eq, inArray, like } from "drizzle-orm";
import type { Db } from "@/db/types";
import { conversations, flowTestRuns } from "@/db/schema";
import { FLOW_SCENARIO_PREFIX, parseFlowScenario } from "./config";

/** A predicate: whether a question (normalised key) of a conversation is hidden from Knowledge. */
export type QuestionHidden = (conversationId: string | null | undefined, key: string) => boolean;

export async function flowQuestionFilter(db: Db, accountId: string): Promise<QuestionHidden> {
  const convs = await db.select({ id: conversations.id, scenario: conversations.scenario }).from(conversations)
    .where(and(eq(conversations.accountId, accountId), eq(conversations.isTest, true), like(conversations.scenario, `${FLOW_SCENARIO_PREFIX}%`)));
  if (!convs.length) return () => false;
  const runOf = new Map(convs.map((c) => [c.id, parseFlowScenario(c.scenario)?.runId ?? ""]));
  const runIds = [...new Set([...runOf.values()].filter((r) => /^[0-9a-f-]{36}$/i.test(r)))];
  const runs = runIds.length
    ? await db.select({ id: flowTestRuns.id, progress: flowTestRuns.progress }).from(flowTestRuns).where(and(eq(flowTestRuns.accountId, accountId), inArray(flowTestRuns.id, runIds)))
    : [];
  const released = new Map(runs.map((r) => [r.id, new Set(r.progress.released ?? [])]));
  return (conversationId, key) => {
    if (!conversationId || !runOf.has(conversationId)) return false;
    return !released.get(runOf.get(conversationId)!)?.has(key);
  };
}
