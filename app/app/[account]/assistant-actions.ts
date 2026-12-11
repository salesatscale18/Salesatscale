"use server";

/**
 * The setup assistant's server actions (the panel; lib/assistant/README.md). Access comes from requireAccount;
 * who may confirm is decided here, on the server (canConfirm: the account's own members, not platform staff).
 * The turn itself streams from ./assistant/turn/route.ts.
 */
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { appDb, requireAccount } from "@/lib/auth/account";
import { confirmChange, confirmChanges, discardChange, proposePublishAfter } from "@/lib/assistant/changes";
import { conversationView, getConversation, openConversation } from "@/lib/assistant/service";
import { isAssistantScope, type ChatResult } from "@/lib/assistant/types";
import { RESULT_TEXT } from "@/lib/assistant/wording";

async function view(slug: string, conversationId: string, error?: string, opts: { greeting?: boolean } = {}): Promise<ChatResult> {
  const a = await requireAccount(slug);
  const v = await conversationView(appDb, a, conversationId, opts);
  if (!v) return { ok: false, error: RESULT_TEXT.notFound };
  return error ? { ok: false, error, view: v } : { ok: true, view: v };
}

export async function openAssistantAction(slug: string, scope: string, fresh = false): Promise<ChatResult> {
  const a = await requireAccount(slug);
  const conv = await openConversation(appDb, a.account.id, a.user.id, isAssistantScope(scope) ? scope : "all", { fresh });
  // Opening: the setup greeting (code-built, no model call) names the next missing item.
  return view(slug, conv.id, undefined, { greeting: true });
}

export async function assistantStateAction(slug: string, conversationId: string): Promise<ChatResult> {
  return view(slug, conversationId);
}

export async function confirmChangeAction(slug: string, conversationId: string, changeId: string): Promise<ChatResult> {
  const a = await requireAccount(slug);
  const r = await confirmChange(appDb, a, a.account.id, changeId);
  if (r.ok) revalidatePath(`/app/${a.account.slug}`, "layout");
  // A confirmed website is read after the response, as on the Sources page.
  if (r.ok && r.later) after(r.later);
  return view(slug, r.ok ? r.change.conversationId : r.change?.conversationId ?? conversationId, r.ok ? undefined : r.error);
}

export async function confirmChangesAction(slug: string, conversationId: string, changeIds: string[]): Promise<ChatResult> {
  const a = await requireAccount(slug);
  if (!(await getConversation(appDb, a.account.id, conversationId))) return { ok: false, error: RESULT_TEXT.notFound };
  const r = await confirmChanges(appDb, a, a.account.id, Array.isArray(changeIds) ? changeIds.filter((x) => typeof x === "string") : []);
  if (r.ok) revalidatePath(`/app/${a.account.slug}`, "layout");
  if (r.ok) for (const x of r.results) if (x.ok && x.later) after(x.later);
  const failed = r.ok ? r.results.find((x) => !x.ok) : null;
  return view(slug, conversationId, !r.ok ? r.error : failed && !failed.ok ? failed.error : undefined);
}

export async function discardChangeAction(slug: string, conversationId: string, changeId: string): Promise<ChatResult> {
  const a = await requireAccount(slug);
  const r = await discardChange(appDb, a, a.account.id, changeId);
  return view(slug, r.ok ? r.change.conversationId : conversationId, r.ok ? undefined : r.error);
}

/** "Publish now?" on a confirmed draft change: a publish card made by code, confirmed like any other (members only). */
export async function proposePublishAction(slug: string, conversationId: string, changeId: string): Promise<ChatResult> {
  const a = await requireAccount(slug);
  const r = await proposePublishAfter(appDb, a, a.account.id, changeId);
  return view(slug, r.ok ? r.change.conversationId : conversationId, r.ok ? undefined : r.error);
}
