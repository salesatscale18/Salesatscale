"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { AnthropicLlm, llmConfigured } from "@/lib/agent/llm";
import { getConversation, publishDraftVersion, rollbackTo } from "@/lib/agent/service";
import { startTestLabChat } from "@/lib/chat/start";
import { runBuyerTurn } from "@/lib/agent/turn";
import { scenarioById } from "@/lib/agent/scenarios";
import { isUuid } from "@/lib/security/ids";
import { spendCapped } from "@/lib/ai/usage";
import { rateLimit } from "@/lib/security/rate-limit";

const path = (slug: string) => `/app/${slug}/setup/test-lab`;
const access = (form: FormData) => requireAccount(String(form.get("slug") ?? ""));

export async function publishAction(form: FormData) {
  const a = await access(form);
  const v = await publishDraftVersion(appDb, actorOf(a), a.account.id);
  revalidatePath(path(a.account.slug));
  redirect(v ? `${path(a.account.slug)}?published=${v}` : path(a.account.slug));
}

export async function rollbackAction(form: FormData) {
  const a = await access(form);
  const versionId = String(form.get("versionId") ?? "");
  const v = isUuid(versionId) ? await rollbackTo(appDb, actorOf(a), a.account.id, versionId) : null;
  revalidatePath(path(a.account.slug));
  redirect(v ? `${path(a.account.slug)}?rolledback=${v}` : path(a.account.slug));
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
    // V2 chat prompt (lib/agent/v2/switch.ts): only a super admin's request marks the chat (checked again there).
    promptV2By: form.get("promptV2") === "1" && a.user.role === "super_admin" ? { id: a.user.id, role: a.user.role } : null,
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
