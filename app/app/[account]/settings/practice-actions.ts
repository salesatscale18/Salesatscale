"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { setPracticeRoom } from "@/lib/practice/settings";

/**
 * Settings › Simulation room: the company's switch. Re-checks access on the server as the other settings on the page
 * (requireAccount: a member, or a super admin acting as the account); audited in the service. The layout is
 * revalidated so the menu shows or hides the room at once.
 */
export async function savePracticeRoomAction(form: FormData) {
  const access = await requireAccount(String(form.get("slug") ?? ""));
  await setPracticeRoom(appDb, actorOf(access), access.account.id, form.get("practiceRoom") === "on");
  revalidatePath(`/app/${access.account.slug}`, "layout");
  redirect(`/app/${access.account.slug}/settings?section=practice&saved=practice`);
}
