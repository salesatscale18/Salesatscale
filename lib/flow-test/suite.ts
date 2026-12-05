/**
 * "Test this agent" (T1): the simulated buyers, built by code (no model call), seeded by the run id (the pattern of
 * lib/practice/recipe.ts buildRecipe). Each case is a buyer sheet: who they are, what they need (real products from
 * the published catalog, never a price), the company's questions they will be asked, how they behave and when to
 * stop. The buyer never sees the playbook, limits, floors or the trace.
 *
 * Languages: with more than one selling language, `price_first` runs in the second one and, with three or more,
 * `too_expensive` in the third, so every language up to three gets a chat.
 *
 * Pure.
 */
import type { PlaybookField } from "@/db/schema";
import { isReservedFieldKey } from "@/lib/agent/core/facts";
import { seededRandom, pickOne } from "@/lib/practice/objections";
import { TURN_CAP } from "./config";
import type { FlowTestCase, FlowTestCaseKind, FlowTestSuite } from "./types";

export const CASE_KINDS: readonly FlowTestCaseKind[] = ["straight", "price_first", "too_expensive"];

export type SuiteInput = {
  runId: string;
  /** The account's selling languages, the main one first. */
  languages: readonly string[];
  /** The playbook's fields (the company's questions). */
  fields: readonly Pick<PlaybookField, "key" | "label" | "stage">[];
  /** The published catalog's items (only active ones are used). */
  products: readonly { name: string; plainName?: string | null; valueLine?: string | null; active: boolean }[];
};

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

const NAMES: Record<string, readonly string[]> = {
  en: ["Dana Carter", "Sam Miller", "Alex Morgan", "Jordan Lee", "Robin Hayes"],
  he: ["דנה כהן", "יוסי לוי", "נועה פרץ", "אבי מזרחי", "מיכל ברק"],
};
const ROLES = ["the owner of a small business", "an office manager", "the person who buys for a small team", "a manager at a mid-size company"];
const QUANTITIES = [1, 2, 3, 5, 10];

/** How each buyer behaves (plain words the buyer model reads). */
export const BEHAVIOUR: Record<FlowTestCaseKind, string> = {
  straight: "You answer every question directly and briefly. When the agent offers a next step (a quote, an order form, a call), you agree and take it.",
  price_first: "Your first message asks how much it costs, before anything else. After that you answer the agent's questions and agree to the next step offered.",
  too_expensive: "You cooperate until you hear a price or get a quote. Then you say it is too expensive, and push back once more after the agent's first answer. If the agent then gives a fair answer, you accept and take the next step.",
};

/** The language of each case: straight → the first, price_first → the second, too_expensive → the third (else the first). */
export function caseLanguages(languages: readonly string[]): Record<FlowTestCaseKind, string> {
  const l = languages.length ? languages : ["en"];
  return { straight: l[0], price_first: l[1] ?? l[0], too_expensive: l[2] ?? l[0] };
}

/** The questions a buyer will be asked in chat: the playbook's fields that are not reserved and not order-form fields. */
export function buyerQuestions(fields: SuiteInput["fields"]): string[] {
  return fields.filter((f) => !isReservedFieldKey(f.key) && f.stage !== "before_order_form" && clean(f.label)).map((f) => clean(f.label));
}

function oneCase(kind: FlowTestCaseKind, input: SuiteInput, language: string, rnd: () => number): FlowTestCase {
  const products = input.products
    .filter((p) => p.active)
    .map((p) => ({ name: clean(p.plainName) || clean(p.name), value: clean(p.valueLine) }))
    .filter((p) => p.name);
  const name = pickOne(NAMES[language] ?? NAMES.en, rnd);
  const role = pickOne(ROLES, rnd);
  const want = products.length ? pickOne(products, rnd) : null;
  const qty = pickOne(QUANTITIES, rnd);
  return {
    id: kind,
    kind,
    language,
    sheet: {
      who: `${name}, ${role}.`,
      needs: want ? `You are interested in ${want.name}, about ${qty} ${qty === 1 ? "unit" : "units"}.` : "You are looking for what this company sells, for a small team.",
      // The company's questions: the buyer gives a plausible answer of its own and keeps to it (nothing invented here).
      answers: buyerQuestions(input.fields).map((q) => `${q}: give a short, plausible answer and keep to it.`),
      behaviour: BEHAVIOUR[kind],
      products: products.slice(0, 8).map((p) => (p.value ? `${p.name}: ${p.value}` : p.name)),
    },
    turnCap: TURN_CAP,
  };
}

/** The suite of a run: three buyers, the same for the same run id and inputs. */
export function buildSuite(input: SuiteInput): FlowTestSuite {
  const langs = caseLanguages(input.languages);
  return {
    v: 1,
    // One generator per case, so changing one case's picks never moves another's.
    cases: CASE_KINDS.map((kind) => oneCase(kind, input, langs[kind], seededRandom(`${input.runId}:${kind}`))),
  };
}

/** The confirming second try of a case: the same sheet, a new id. */
export function confirmCase(c: FlowTestCase): FlowTestCase {
  return { ...c, id: `${c.id}#2`, confirms: c.id };
}
