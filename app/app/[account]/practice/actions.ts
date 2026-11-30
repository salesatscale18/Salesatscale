"use server";

import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { appDb, requireAccount } from "@/lib/auth/account";
import { isUuid } from "@/lib/security/ids";
import { spendCapped } from "@/lib/ai/usage";
import { maySeePracticeSession, practiceAccess } from "@/lib/practice/access";
import { practiceModel } from "@/lib/practice/model";
import { loadPracticeSession, startPracticeSession } from "@/lib/practice/service";
import { runPracticeTurn } from "@/lib/practice/buyer";
import { scorePracticeSession } from "@/lib/practice/judge";
import { activeCallOn } from "@/lib/voice/one-agent";
import { voiceMode } from "@/lib/voice/settings";

const path = (slug: string) => `/app/${slug}/practice`;

/**
 * The account (requireAccount: a member, or a super admin acting as it) and the Simulation room's switch on the
 * server: 404 for everyone, super admins too, while the company has the room off.
 */
async function access(form: FormData) {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  if (practiceAccess(a.account) !== "ok") notFound();
  return a;
}

type Access = Awaited<ReturnType<typeof access>>;

/** A session this person may act on: their own (a super admin: any of the account's); null otherwise. */
async function mine(a: Access, sessionId: string) {
  const found = isUuid(sessionId) ? await loadPracticeSession(appDb, a.account.id, sessionId) : null;
  return found && maySeePracticeSession(a.user, found.session) ? found : null;
}

/** Starts a session (no model call: the person writes first). */
export async function startPracticeAction(form: FormData) {
  const a = await access(form);
  const base = path(a.account.slug);
  if (await spendCapped(appDb, a.account.id)) redirect(`${base}?error=spend_cap`);
  const versionId = String(form.get("versionId") ?? "");
  const mode = String(form.get("mode") ?? "chat") === "chat" ? "chat" : "voice";
  // A voice session needs calls on (VOICE_REALTIME): no session that could never call.
  if (mode === "voice" && voiceMode() === "off") redirect(`${base}?error=voice_off`);
  const r = await startPracticeSession(appDb, a.account.id, a.user.id, {
    personaId: String(form.get("persona") ?? ""),
    language: String(form.get("language") ?? ""),
    versionId: isUuid(versionId) ? versionId : undefined,
    mode,
  });
  revalidatePath(base);
  redirect(r.ok ? `${base}?s=${r.sessionId}` : `${base}?error=${r.reason === "buyer_language" ? "buyer_language" : "start"}`);
}

/** "Practise again": a new session with the same buyer, language and playbook version as the one shown. */
export async function practiseAgainAction(form: FormData) {
  const a = await access(form);
  const base = path(a.account.slug);
  const sessionId = String(form.get("sessionId") ?? "");
  const found = await mine(a, sessionId);
  if (!found) redirect(base);
  if (await spendCapped(appDb, a.account.id)) redirect(`${base}?s=${sessionId}&error=spend_cap`);
  const r = await startPracticeSession(appDb, a.account.id, a.user.id, {
    personaId: found.session.personaId, language: found.session.language, versionId: found.conversation.agentVersionId, mode: found.session.mode,
  });
  revalidatePath(base);
  redirect(r.ok ? `${base}?s=${r.sessionId}` : `${base}?error=start`);
}

const TURN_ERRORS: Record<string, string> = {
  rate_limited: "rate_limited", spend_cap: "spend_cap", budget: "budget", error: "model", not_open: "not_open",
};

/**
 * Sends the person's line and gets the buyer's reply (one model call, on this click only). With `retry`, the buyer
 * answers the person's last line again after a failed reply.
 */
export async function sendPracticeMessageAction(form: FormData) {
  const a = await access(form);
  const base = path(a.account.slug);
  const sessionId = String(form.get("sessionId") ?? "");
  const found = await mine(a, sessionId);
  if (!found) redirect(base);
  const back = `${base}?s=${sessionId}`;
  const retry = form.get("retry") === "1";
  const text = retry ? "" : String(form.get("text") ?? "").trim();
  if (!retry && !text) redirect(back);
  const llm = practiceModel();
  if (!llm) redirect(`${back}&error=no_key`);
  const r = await runPracticeTurn(appDb, llm, { accountId: a.account.id, conversationId: found.conversation.id, userId: a.user.id, text });
  revalidatePath(base);
  const error = TURN_ERRORS[r.status];
  redirect(error ? `${back}&error=${error}` : `${back}#end`);
}

const SCORE_ERRORS: Record<string, string> = {
  too_short: "too_short", rate_limited: "rate_limited", spend_cap: "spend_cap", budget: "budget", failed: "score_failed",
};

/** "End and get scorecard" (and its retry): ends the session and runs the judge (one model call, on this click only). */
export async function scorePracticeAction(form: FormData) {
  const a = await access(form);
  const base = path(a.account.slug);
  const sessionId = String(form.get("sessionId") ?? "");
  const found = await mine(a, sessionId);
  if (!found) redirect(base);
  const back = `${base}?s=${sessionId}`;
  // A voice session: not while a call on it is still running (its last lines are not stored yet).
  if (await activeCallOn(appDb, a.account.id, found.conversation.id)) redirect(`${back}&error=in_call`);
  const llm = practiceModel();
  if (!llm) redirect(`${back}&error=no_key`);
  const r = await scorePracticeSession(appDb, llm, { accountId: a.account.id, sessionId });
  revalidatePath(base);
  if (r.status === "not_found") redirect(base);
  // Another click or tab holds the scoring claim: back to the session, which shows "Writing the scorecard…".
  if (r.status === "already_scoring") redirect(back);
  const error = SCORE_ERRORS[r.status];
  redirect(error ? `${back}&error=${error}` : `${back}#scorecard`);
}
