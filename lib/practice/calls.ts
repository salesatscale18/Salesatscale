/**
 * Simulation room voice calls (phase 2): one practice call per account at a time, and "End my call". A practice call
 * is a test voice session (lib/voice/service.ts createVoiceSession, isTest) on a "practice" conversation; the test
 * lab's own checks leave these out and these leave the lab's calls out, so neither blocks or ends the other.
 */
import type { Db } from "@/db/types";
import { endUserTestVoiceSessions, runningTestVoiceSession } from "@/lib/voice/service";

/** A practice call already running on this account (live, or pending within the ticket's life), and who started it. */
export function runningPracticeCall(db: Db, accountId: string, now = new Date()) {
  return runningTestVoiceSession(db, accountId, now, "practice");
}

/** Ends this user's running practice calls on the account (the relay notices within a few seconds). */
export function endUserPracticeCalls(db: Db, accountId: string, userId: string, now = new Date()) {
  return endUserTestVoiceSessions(db, accountId, userId, now, "practice");
}
