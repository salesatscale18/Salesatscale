"use server";

import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { practiceAccess } from "@/lib/practice/access";
import { objectionAnchor } from "./anchor";
import {
  createProfile, getProfile, parseProfileInput, practicePlaybook, questionsOf, saveObjectionNote, setProfileStatus, updateProfile,
  type ProfileErrors, type ProfileFormInput,
} from "@/lib/practice/profiles";

const room = (slug: string) => `/app/${slug}/practice`;
const path = (slug: string) => `${room(slug)}/setup`;

/**
 * The Simulation room's rule (practiceAccess: every member while the company has the room on; super admins too),
 * checked on the server for every change, as the room's own actions. Changes are scoped by the account and audited
 * (lib/practice/profiles.ts).
 */
async function access(form: FormData) {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  if (practiceAccess(a.account) !== "ok") notFound();
  return a;
}

export type ProfileFormState =
  | { status: "idle" }
  | { status: "error"; errors: ProfileErrors; values: ProfileFormInput; attempt: number; formError?: "not_found" };

const str = (form: FormData, k: string) => String(form.get(k) ?? "");

/** The form's values as the parser reads them (answers from `answer.<key>`). */
function formInput(form: FormData): ProfileFormInput {
  const answers: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (k.startsWith("answer.") && typeof v === "string") answers[k.slice("answer.".length)] = v;
  return {
    title: str(form, "title"), who: str(form, "who"), situation: str(form, "situation"),
    readiness: str(form, "readiness"), goodOutcome: str(form, "goodOutcome"), language: str(form, "language"), answers,
  };
}

/** Adds a customer profile, or saves an edit (`profileId`). Errors come back with the values; saved: back to the list. */
export async function saveProfileAction(prev: ProfileFormState, form: FormData): Promise<ProfileFormState> {
  const a = await access(form);
  const attempt = (prev.status === "error" ? prev.attempt : 0) + 1;
  const raw = formInput(form);
  const profileId = str(form, "profileId");
  const fieldKeys = questionsOf(await practicePlaybook(appDb, a.account.id)).map((f) => f.key);
  const parsed = parseProfileInput(raw, { fieldKeys, languages: a.account.languages });
  if (!parsed.ok) return { status: "error", errors: parsed.errors, values: raw, attempt };
  let id: string;
  if (profileId) {
    const row = (await getProfile(appDb, a.account.id, profileId)) ? await updateProfile(appDb, actorOf(a), a.account.id, profileId, parsed.value, fieldKeys) : null;
    if (!row) return { status: "error", errors: {}, values: raw, attempt, formError: "not_found" };
    id = row.id;
  } else {
    id = (await createProfile(appDb, actorOf(a), a.account.id, parsed.value)).id;
  }
  revalidatePath(room(a.account.slug));
  redirect(`${path(a.account.slug)}?saved=${id}`);
}

/** Archive or restore a customer profile. */
export async function setProfileStatusAction(form: FormData) {
  const a = await access(form);
  const status = str(form, "status") === "active" ? "active" : "archived";
  const ok = await setProfileStatus(appDb, actorOf(a), a.account.id, str(form, "profileId"), status);
  revalidatePath(room(a.account.slug));
  redirect(ok ? path(a.account.slug) : `${path(a.account.slug)}?error=not_found`);
}

/**
 * One catalogue entry's switch and "what is usually behind it" note (one form per entry: the switch submits it with
 * the note as it stands). Never the last entry that is on.
 */
export async function saveObjectionNoteAction(form: FormData) {
  const a = await access(form);
  const key = str(form, "key");
  const r = await saveObjectionNote(appDb, actorOf(a), a.account.id, { key, behind: form.get("behind"), enabled: form.get("enabled") === "on" });
  revalidatePath(room(a.account.slug));
  const entry = encodeURIComponent(key);
  const error = r.ok ? null : r.reason === "too_long" ? "note_too_long" : r.reason;
  redirect(`${path(a.account.slug)}?${error ? `error=${error}&` : "noted=1&"}entry=${entry}#${objectionAnchor(key)}`);
}
