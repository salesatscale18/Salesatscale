"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { setVoiceBuyerCalls } from "@/lib/voice/buyer";
import { voiceMode } from "@/lib/voice/settings";
import { parseRecordingSettings, saveRecordingSettings } from "@/lib/voice/recording-settings";

/**
 * Settings › Voice: "Let buyers call the agent", call recording and the recording notice. Re-checks access on the
 * server (as the other settings) and that voice calls are on for the platform. A refused "calls on" comes back as
 * `error=flow_not_on_calls` (the other settings on the page are still saved).
 */
export async function saveVoiceBuyerCallsAction(form: FormData) {
  const access = await requireAccount(String(form.get("slug") ?? ""));
  const back = `/app/${access.account.slug}/settings?section=voice`;
  if (voiceMode() === "off") redirect(`/app/${access.account.slug}/settings`);
  // Turning buyer calls ON is refused while the live version stores a conversation flow calls cannot run (checked in
  // setVoiceBuyerCalls, on the server); the page then shows why (VoiceSection's `error`, re-read from the live version).
  const calls = await setVoiceBuyerCalls(appDb, actorOf(access), access.account.id, form.get("buyerCalls") === "on");
  // Call recording and its notice (company level): validated as two booleans, saved and audited on the server.
  await saveRecordingSettings(appDb, actorOf(access), access.account.id, parseRecordingSettings(form));
  revalidatePath(`/app/${access.account.slug}`, "layout");
  redirect(calls.ok ? `${back}&saved=voice` : `${back}&error=${calls.reason}`);
}
