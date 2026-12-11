"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { saveTraceKeepDays } from "@/lib/trace/retention";

/**
 * Settings › Privacy: how long what the agent read is kept (lib/trace/retention.ts). The account check of the other
 * company settings (requireAccount: every member of the account, or a super admin acting in it); the value is
 * validated and the change audited by saveTraceKeepDays. A value outside the list changes nothing.
 */
export async function saveTraceKeepDaysAction(form: FormData) {
  const access = await requireAccount(String(form.get("slug") ?? ""));
  const back = `/app/${access.account.slug}/settings?section=privacy`;
  const r = await saveTraceKeepDays(appDb, actorOf(access), access.account.id, form.get("traceKeepDays"));
  if (r === "invalid" || r === "not_found") redirect(`${back}&error=invalid`);
  revalidatePath(`/app/${access.account.slug}`, "layout");
  redirect(`${back}&saved=privacy`);
}
