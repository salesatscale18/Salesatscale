"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { seesPlatformDetails } from "@/lib/auth/display";
import { t } from "@/lib/i18n";
import { deleteTraceRead, traceInstructionsFor, turnDetailFor } from "@/lib/trace/show";
import type { TurnDetailView } from "@/lib/trace/view";

/**
 * Agent trace details, on demand (WP2). Each call re-checks on the server: the account (requireAccount: no access →
 * not found), and the platform role (seesPlatformDetails) for the technical layer, the instructions and what the
 * agent read. A message of another account reads as not found (null). Bound by the conversation pages:
 * `traceDetailAction.bind(null, slug, messageId)`.
 */
export async function traceDetailAction(slug: string, messageId: string): Promise<TurnDetailView | null> {
  const access = await requireAccount(String(slug ?? ""));
  return turnDetailFor(appDb, { accountId: access.account.id, slug: access.account.slug, platform: seesPlatformDetails(access) }, String(messageId ?? ""), t);
}

/** The instructions text a reply was written with: platform staff only (null for everyone else, and when none is stored). */
export async function traceInstructionsAction(slug: string, messageId: string): Promise<string | null> {
  const access = await requireAccount(String(slug ?? ""));
  if (!seesPlatformDetails(access)) return null;
  return traceInstructionsFor(appDb, access.account.id, String(messageId ?? ""));
}

/**
 * "Delete what the agent read" on a conversation (lead page): the same gate as deleting a call recording (account
 * admins and a super admin acting in the account, from the access row), then every reply's kept text is removed and
 * the deletion audited. Returns to `back` when it is a page of this account, else the account's home.
 */
export async function deleteTraceReadAction(form: FormData) {
  const access = await requireAccount(String(form.get("slug") ?? ""));
  const r = await deleteTraceRead(appDb, { role: access.role, actor: actorOf(access) }, access.account.id, String(form.get("conversationId") ?? ""));
  const base = `/app/${access.account.slug}`;
  const back = String(form.get("back") ?? "");
  const safe = back === base || back.startsWith(`${base}/`) || back.startsWith(`${base}?`) ? back : base;
  revalidatePath(base, "layout");
  if (!r.ok) redirect(safe);
  const [path, hash = ""] = safe.split("#");
  redirect(`${path}${path.includes("?") ? "&" : "?"}notice=trace_deleted${hash ? `#${hash}` : ""}`);
}
