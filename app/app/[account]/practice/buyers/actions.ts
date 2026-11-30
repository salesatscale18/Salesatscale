"use server";

import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { practiceAccess } from "@/lib/practice/access";
import {
  buyerQuestions, createCompanyBuyer, parseBuyerInput, setCompanyBuyerStatus, setPlatformBuyerOn, updateCompanyBuyer, getCompanyBuyer,
  type BuyerErrors, type BuyerFormInput,
} from "@/lib/practice/company-buyers";

const path = (slug: string) => `/app/${slug}/practice/buyers`;

/**
 * The Simulation room's rule (practiceAccess: every member while the company has the room on; super admins too),
 * checked on the server for every change. Managing buyers follows the room's rule (the product has one member role).
 */
async function access(form: FormData) {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  if (practiceAccess(a.account) !== "ok") notFound();
  return a;
}

export type BuyerFormState =
  | { status: "idle" }
  | { status: "error"; errors: BuyerErrors; values: BuyerFormInput; attempt: number; formError?: "not_found" };

const str = (form: FormData, k: string) => String(form.get(k) ?? "");

/** The form's values as the parser reads them (answers from `answer.<key>`, plays from the checkboxes). */
function formInput(form: FormData): BuyerFormInput {
  const answers: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (k.startsWith("answer.") && typeof v === "string") answers[k.slice("answer.".length)] = v;
  return {
    name: str(form, "name"), look: str(form, "look"), title: str(form, "title"), description: str(form, "description"), difficulty: str(form, "difficulty"),
    who: str(form, "who"), situation: str(form, "situation"), attitude: str(form, "attitude"),
    concernSurface: str(form, "concernSurface"), concernWhen: str(form, "concernWhen"), concernHidden: str(form, "concernHidden"), concernSettles: str(form, "concernSettles"),
    practicalQuestion: str(form, "practicalQuestion"), goodOutcome: str(form, "goodOutcome"), language: str(form, "language"),
    answers, plays: form.getAll("plays").map(String),
  };
}

/** Adds a buyer, or saves an edit (`buyerId`). Errors come back with the values; saved: back to the list. */
export async function saveBuyerAction(prev: BuyerFormState, form: FormData): Promise<BuyerFormState> {
  const a = await access(form);
  const attempt = (prev.status === "error" ? prev.attempt : 0) + 1;
  const raw = formInput(form);
  const buyerId = str(form, "buyerId");
  const fieldKeys = (await buyerQuestions(appDb, a.account.id)).map((f) => f.key);
  const parsed = parseBuyerInput(raw, { fieldKeys, languages: a.account.languages });
  if (!parsed.ok) return { status: "error", errors: parsed.errors, values: raw, attempt };
  let id: string;
  if (buyerId) {
    const row = (await getCompanyBuyer(appDb, a.account.id, buyerId)) ? await updateCompanyBuyer(appDb, actorOf(a), a.account.id, buyerId, parsed.value, fieldKeys) : null;
    if (!row) return { status: "error", errors: {}, values: raw, attempt, formError: "not_found" };
    id = row.id;
  } else {
    id = (await createCompanyBuyer(appDb, actorOf(a), a.account.id, parsed.value)).id;
  }
  revalidatePath(`/app/${a.account.slug}/practice`);
  redirect(`${path(a.account.slug)}?saved=${id}`);
}

/** Archive or restore a company buyer (never the last available buyer). */
export async function setBuyerStatusAction(form: FormData) {
  const a = await access(form);
  const status = str(form, "status") === "active" ? "active" : "archived";
  const r = await setCompanyBuyerStatus(appDb, actorOf(a), a.account.id, str(form, "buyerId"), status);
  revalidatePath(`/app/${a.account.slug}/practice`);
  redirect(r.ok ? path(a.account.slug) : `${path(a.account.slug)}?error=${r.reason}`);
}

/** Switch a platform buyer on or off for this company (never the last available buyer off). */
export async function setPlatformBuyerAction(form: FormData) {
  const a = await access(form);
  const r = await setPlatformBuyerOn(appDb, actorOf(a), a.account.id, str(form, "personaId"), form.get("on") === "on");
  revalidatePath(`/app/${a.account.slug}/practice`);
  redirect(r.ok ? path(a.account.slug) : `${path(a.account.slug)}?error=${r.reason}`);
}
