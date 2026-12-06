"use server";

/**
 * "Test this agent" (lib/flow-test): Stop and "Add the answer". The account is resolved on the server
 * (requireAccount); only the account's own admins may act (canConfirm), checked again in the service.
 */
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { appDb, requireAccount } from "@/lib/auth/account";
import { canConfirm } from "@/lib/assistant/changes";
import { isUuid } from "@/lib/security/ids";
import { flowTestEnabled } from "@/lib/flow-test/config";
import { cancelFlowTest, releaseQuestion } from "@/lib/flow-test/service";

const path = (slug: string) => `/app/${slug}/setup/test-lab`;

export async function cancelFlowTestAction(form: FormData) {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  const runId = String(form.get("runId") ?? "");
  if (flowTestEnabled() && isUuid(runId)) await cancelFlowTest(appDb, { accountId: a.account.id, userId: a.user.id, canRun: canConfirm(a) }, runId);
  revalidatePath(path(a.account.slug));
  redirect(path(a.account.slug));
}

/** "Add the answer": the question shows in Knowledge from now on, and Knowledge opens to answer it. */
export async function releaseQuestionAction(form: FormData) {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  const runId = String(form.get("runId") ?? "");
  const key = String(form.get("key") ?? "");
  const ok = flowTestEnabled() && isUuid(runId) ? await releaseQuestion(appDb, { accountId: a.account.id, userId: a.user.id, canRun: canConfirm(a) }, runId, key) : false;
  revalidatePath(`/app/${a.account.slug}/setup/knowledge`);
  redirect(ok ? `/app/${a.account.slug}/setup/knowledge#kq-form` : path(a.account.slug));
}
