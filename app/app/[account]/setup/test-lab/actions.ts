"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { AnthropicLlm, llmConfigured } from "@/lib/agent/llm";
import { getConversation, makeLive, renameVersion, saveAndMakeLive, saveVersion, startFromVersion, undoMakeLive } from "@/lib/agent/service";
import { startTestLabChat } from "@/lib/chat/start";
import { runBuyerTurn } from "@/lib/agent/turn";
import { scenarioById } from "@/lib/agent/scenarios";
import { isUuid } from "@/lib/security/ids";
import { spendCapped } from "@/lib/ai/usage";
import { rateLimit } from "@/lib/security/rate-limit";
import { flowTestEnabled } from "@/lib/flow-test/config";
import { currentDraftId, versionTestResult } from "@/lib/flow-test/service";

const path = (slug: string) => `/app/${slug}/setup/test-lab`;
const access = (form: FormData) => requireAccount(String(form.get("slug") ?? ""));

/*
 * Agent versions (owner, 4 Dec): Save version, Save and make live, Make live
 * (with Undo), Start from this version, Rename. Every action resolves the
 * account on the server (requireAccount), as Publish and Rollback did; the
 * service functions check the version belongs to the account.
 */

/**
 * "Test this agent" (flow test, while FLOW_TEST_ENABLED is on): before Make live, a version that was not tested in
 * its current state, or whose test has open blockers, gets a warning with "Make live anyway" (posted with
 * anyway=1). It never blocks. `versionId` "draft": the draft (Save and make live). Null: no warning.
 */
async function testWarning(accountId: string, versionId: string): Promise<{ state: "untested" | "blockers"; versionId: string; blockers: number } | null> {
  if (!flowTestEnabled()) return null;
  const id = versionId === "draft" ? (await currentDraftId(appDb, accountId)) : versionId;
  if (!id) return null;
  const { state, blockers } = await versionTestResult(appDb, accountId, id);
  return state === "clean" ? null : { state, versionId: id, blockers };
}

/** The warning's query: its state and version, and how many blockers ("lb") when it has them. */
const warnQuery = (w: { state: string; versionId: string; blockers: number }) =>
  `live_warn=${w.state}&lv=${w.versionId}${w.state === "blockers" ? `&lb=${w.blockers}` : ""}`;

/** After Make live: "v7 is live" with Undo when another version was live before. */
const liveHref = (slug: string, version: number, previousId: string | null) =>
  `${path(slug)}?published=${version}${previousId ? `&undo=${previousId}` : ""}`;

/** "Save version": the draft becomes a saved version with the submitted name (≤40 characters; empty = none). */
export async function saveVersionAction(form: FormData) {
  const a = await access(form);
  const r = await saveVersion(appDb, actorOf(a), a.account.id, String(form.get("name") ?? ""));
  revalidatePath(path(a.account.slug));
  redirect(r ? `${path(a.account.slug)}?saved=${r.version}&draft=${r.draftVersion}` : path(a.account.slug));
}

/**
 * "Save and make live" (Save version's dialog, the Playbook draft bar, Compare): the version checks first, then
 * both steps. A posted name is the version's name; without one the draft's name stays.
 */
export async function publishAction(form: FormData) {
  const a = await access(form);
  const draft = form.get("anyway") === "1" ? null : await testWarning(a.account.id, "draft");
  if (draft) {
    const name = form.has("name") ? `&ln=${encodeURIComponent(String(form.get("name") ?? "").slice(0, 40))}` : "";
    redirect(`${path(a.account.slug)}?${warnQuery(draft)}&via=publish${name}`);
  }
  const r = await saveAndMakeLive(appDb, actorOf(a), a.account.id, { name: form.has("name") ? String(form.get("name") ?? "") : undefined });
  revalidatePath(path(a.account.slug));
  if (!r.ok && r.reason === "checks") redirect(`${path(a.account.slug)}?live_error=${r.problems.join(",")}`);
  redirect(r.ok ? liveHref(a.account.slug, r.version, r.previousId) : path(a.account.slug));
}

/** "Make live" on a saved version (the old live one goes back to saved). */
export async function makeLiveAction(form: FormData) {
  const a = await access(form);
  const versionId = String(form.get("versionId") ?? "");
  const warn = isUuid(versionId) && form.get("anyway") !== "1" ? await testWarning(a.account.id, versionId) : null;
  if (warn) redirect(`${path(a.account.slug)}?${warnQuery(warn)}`);
  const r = isUuid(versionId) ? await makeLive(appDb, actorOf(a), a.account.id, versionId) : null;
  revalidatePath(path(a.account.slug));
  if (r && !r.ok && r.reason === "checks") redirect(`${path(a.account.slug)}?live_error=${r.problems.join(",")}&lv=${versionId}`);
  redirect(r?.ok ? liveHref(a.account.slug, r.version, r.previousId) : path(a.account.slug));
}

/** Undo on "v7 is live": the version live before becomes live again (lib/agent/service.ts undoMakeLive). */
export async function undoMakeLiveAction(form: FormData) {
  const a = await access(form);
  const versionId = String(form.get("versionId") ?? "");
  const r = isUuid(versionId) ? await undoMakeLive(appDb, actorOf(a), a.account.id, versionId) : null;
  revalidatePath(path(a.account.slug));
  redirect(r?.ok ? `${path(a.account.slug)}?undone=${r.version}` : path(a.account.slug));
}

/** The old "Make live again" form: Make live. */
export async function rollbackAction(form: FormData) {
  return makeLiveAction(form);
}

/**
 * "Start from this version": the draft becomes a copy of a saved or the live version. `save=1` ("Save and
 * continue") first saves the draft's unsaved changes as a version (no name); otherwise they are discarded, which
 * the page only offers after asking.
 */
export async function startFromVersionAction(form: FormData) {
  const a = await access(form);
  const versionId = String(form.get("versionId") ?? "");
  if (!isUuid(versionId)) redirect(path(a.account.slug));
  const saved = form.get("save") === "1" ? await saveVersion(appDb, actorOf(a), a.account.id, "") : null;
  const r = await startFromVersion(appDb, actorOf(a), a.account.id, versionId);
  revalidatePath(path(a.account.slug));
  redirect(r ? `${path(a.account.slug)}?from_version=${r.version}&draft=${r.draftVersion}${saved ? `&saved=${saved.version}` : ""}` : path(a.account.slug));
}

/** "Rename" a saved or the live version (≤40 characters; empty = no name). */
export async function renameVersionAction(form: FormData) {
  const a = await access(form);
  const versionId = String(form.get("versionId") ?? "");
  const r = isUuid(versionId) ? await renameVersion(appDb, actorOf(a), a.account.id, versionId, String(form.get("name") ?? "")) : null;
  revalidatePath(path(a.account.slug));
  redirect(r ? `${path(a.account.slug)}?renamed=${r.version}` : path(a.account.slug));
}

export async function startChatAction(form: FormData) {
  const a = await access(form);
  // A scenario brings its own buyer language, if the account speaks it.
  const scenario = scenarioById(String(form.get("scenario") ?? ""));
  const wanted = scenario?.language ?? String(form.get("language"));
  const language = a.account.languages.includes(wanted) ? wanted : a.account.languages[0] ?? "en";
  // At the monthly spend cap no new test chat starts (open chats keep replying).
  if (await spendCapped(appDb, a.account.id)) redirect(`${path(a.account.slug)}?error=spend_cap`);
  // A free chat starts with the agent's opener for the tested version (no model call); a scenario chat stays buyer-first.
  const r = await startTestLabChat(appDb, a.account.id, a.user.id, {
    language, scenario: scenario && scenario.language === language ? scenario.id : null, versionId: isUuid(form.get("versionId")) ? String(form.get("versionId")) : undefined,
  });
  revalidatePath(path(a.account.slug));
  redirect(r ? `${path(a.account.slug)}?c=${r.conversationId}` : path(a.account.slug));
}

export async function sendTestMessageAction(form: FormData) {
  const a = await access(form);
  const conversationId = String(form.get("conversationId") ?? "");
  const text = String(form.get("text") ?? "").trim();
  if (!isUuid(conversationId)) redirect(path(a.account.slug));
  const conv = await getConversation(appDb, a.account.id, conversationId);
  // WhatsApp test chats are driven from the tester's phone, not from this composer.
  if (!conv || !conv.isTest || conv.channel !== "testlab") redirect(path(a.account.slug));
  const back = `${path(a.account.slug)}?c=${conversationId}`;
  if (!text) redirect(back);
  // While a person handles the chat the model is not called, so no key is needed.
  if (conv.status !== "human" && !llmConfigured()) redirect(`${back}&error=no_key`);
  // Each turn spends model tokens: 120 test messages per account per hour.
  if (!(await rateLimit(appDb, `testlab:${a.account.id}`, { limit: 120, windowSeconds: 3600 })).ok) redirect(`${back}&error=rate_limited`);
  const r = await runBuyerTurn(appDb, new AnthropicLlm(), { accountId: a.account.id, conversationId, text, trigger: "test lab" });
  // The redirect goes to the same URL (+ #end): without this the message and the reply only showed after a reload.
  revalidatePath(path(a.account.slug));
  // in_call: a call holds this chat (one agent at a time); the message was not sent.
  redirect(r.status === "error" ? `${back}&error=model` : r.status === "paused" ? `${back}&error=paused` : r.status === "in_call" ? `${back}&error=in_call` : `${back}#end`);
}
