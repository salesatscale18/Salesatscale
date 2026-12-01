"use server";

/**
 * Simulation room voice calls (phase 2). Every action checks on the server: the account (requireAccount: a member,
 * or a super admin acting as it), the Simulation room's switch (lib/practice/access.ts), the session's owner (a super
 * admin: any session of the account) and the voice mode. A practice call is a test
 * voice session on the session's conversation (lib/voice/service.ts createVoiceSession, with the test lab's model and
 * settings from the conversation's agent version); the relay runs it with the practice profile (the AI buyer).
 */
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { agentVersions } from "@/db/schema";
import { appDb, requireAccount } from "@/lib/auth/account";
import { isUuid } from "@/lib/security/ids";
import { platformBudget, spendCapped } from "@/lib/ai/usage";
import { usdRate } from "@/lib/ai/models";
import { maySeePracticeSession, practiceAccess } from "@/lib/practice/access";
import { loadPracticeSession } from "@/lib/practice/service";
import { endUserPracticeCalls, runningPracticeCall } from "@/lib/practice/calls";
import { createVoiceSession } from "@/lib/voice/service";
import { maxCallSeconds, versionModelId, voiceMode, voiceModelLabel } from "@/lib/voice/settings";
import { deploymentCallLimitSec } from "@/lib/voice/socket-limits";
import type { VoiceUnavailableReason } from "@/lib/voice/client/state";
import { minorPerUsd, voiceSocketUrl } from "@/app/app/[account]/setup/test-lab/voice-server";

const path = (slug: string) => `/app/${slug}/practice`;

export type StartPracticeCallResult =
  | {
      ok: true; sessionId: string; ticket: string; wsUrl: string; mode: "scripted" | "live"; maxSec: number;
      /** The voice model's label ("GPT-Realtime mini"): the session's agent version's, as a test-lab call. */
      model: string;
      fx: { currency: string; minorPerUsd: number | null };
    }
  /** `ownCall`: the running practice call that blocks a new one was started by this user (they may end it). */
  | { ok: false; reason: VoiceUnavailableReason; retryAt?: string; ownCall?: boolean };

/** Calls the AI buyer of an open voice practice session: its one-time socket ticket. */
export async function startPracticeCallAction(input: { slug: string; sessionId: string }): Promise<StartPracticeCallResult> {
  const a = await requireAccount(String(input?.slug ?? ""));
  if (practiceAccess(a.account) !== "ok") return { ok: false, reason: "not_allowed" };
  const mode = voiceMode();
  if (mode === "off") return { ok: false, reason: "voice_off" };
  const sessionId = String(input?.sessionId ?? "");
  const found = isUuid(sessionId) ? await loadPracticeSession(appDb, a.account.id, sessionId) : null;
  if (!found || !maySeePracticeSession(a.user, found.session) || found.session.mode !== "voice" || found.session.status !== "open") return { ok: false, reason: "error" };
  if (a.account.status === "paused") return { ok: false, reason: "account_paused" };
  // A live call is refused at the caps before anything is created (scripted calls cost nothing).
  if (mode === "live") {
    if (await spendCapped(appDb, a.account.id)) return { ok: false, reason: "spend_cap" };
    if ((await platformBudget(appDb)).exceeded) return { ok: false, reason: "platform_budget" };
  }
  // One practice call per account at a time (test-lab calls are counted on their own); the caller may end their own.
  const running = await runningPracticeCall(appDb, a.account.id);
  if (running) return { ok: false, reason: "already_in_call", ownCall: running.startedByUserId === a.user.id };
  const s = await createVoiceSession(appDb, { accountId: a.account.id, conversationId: found.conversation.id, userId: a.user.id, isTest: true });
  if (!s.ok) {
    const reason: VoiceUnavailableReason =
      s.reason === "spend_cap" || s.reason === "platform_budget" || s.reason === "rate_limited" || s.reason === "voice_off" || s.reason === "account_paused" || s.reason === "already_in_call"
        ? s.reason : "error";
    return { ok: false, reason, ...(s.retryAt ? { retryAt: s.retryAt.toISOString() } : {}) };
  }
  const [version] = await appDb.select({ voiceSettings: agentVersions.voiceSettings }).from(agentVersions)
    .where(and(eq(agentVersions.id, found.conversation.agentVersionId), eq(agentVersions.accountId, a.account.id)));
  revalidatePath(path(a.account.slug));
  return {
    ok: true, sessionId: s.sessionId, ticket: s.ticket, wsUrl: await voiceSocketUrl(), mode: s.mode,
    maxSec: maxCallSeconds({ settings: version?.voiceSettings ?? null, deadlineSec: deploymentCallLimitSec() }),
    model: voiceModelLabel(versionModelId(version?.voiceSettings)),
    fx: { currency: a.account.currency, minorPerUsd: minorPerUsd(usdRate(a.account.currency)) },
  };
}

/** "End that call": ends this user's running practice calls on the account (the relay notices within a few seconds). */
export async function endMyPracticeCallAction(input: { slug: string }): Promise<{ ok: boolean }> {
  const a = await requireAccount(String(input?.slug ?? ""));
  if (practiceAccess(a.account) !== "ok") return { ok: false };
  await endUserPracticeCalls(appDb, a.account.id, a.user.id);
  revalidatePath(path(a.account.slug));
  return { ok: true };
}
