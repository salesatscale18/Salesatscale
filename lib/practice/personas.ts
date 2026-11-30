/**
 * The Simulation room's buyers (lib/practice): five platform persona templates and buildPersona, which fills a
 * template with the SELLER'S OWN material (opening topic, the playbook's questions, the published catalog in plain
 * words), so the same five buyers work for any product category. Pure: no model call, no database.
 *
 * The templates line up with the product's own sales plays (lib/agent/core/plays.ts): each names the plays it
 * exercises, which the judge reads as part of the standard. They describe behaviour and facts, never sentences to
 * say: a model copies example lines word for word. Nothing here may be specific to one product category
 * (tests/unit/no-pilot-words.test.ts checks the texts).
 */
import type { CatalogItem, Playbook, PlayKey, PracticeBuyer } from "@/db/schema";
import { isReservedFieldKey } from "@/lib/agent/core/facts";
import { readOpener, textIn } from "@/lib/agent/core/opener";
import { isOrderFormField } from "@/lib/agent/playbook-parts";
import { isLocale } from "@/lib/i18n";
import type { PersonaFact, PracticeDifficulty, PracticePersona, PracticePersonaId } from "./types";
import { COMPANY_TEMPLATE_ID, PRACTICE_PERSONA_IDS } from "./types";

export type PersonaTemplate = {
  id: PracticePersonaId;
  /** The buyer's first name (the page and the prompts: "Your name is …"); the face is in ./buyer-look.ts. */
  name: string;
  /** The buyer's type: the page's secondary line under the name. */
  title: string;
  difficulty: PracticeDifficulty;
  /** One line for the picker. */
  description: string;
  /** The buyer's situation (without the company, which buildPersona adds). */
  who: string;
  attitude: string;
  concern: { surface: string; when: string; hidden: string; settles: string } | null;
  practicalQuestion: string | null;
  plays: PlayKey[];
};

export const PERSONA_TEMPLATES: Record<PracticePersonaId, PersonaTemplate> = {
  ready: {
    id: "ready",
    name: "Maya",
    title: "Ready to buy",
    difficulty: "easy",
    description: "Has a clear need and wants to move fast. Understand the need, make a clear offer, close.",
    who: "You run a small business and have a clear, current need for what this company offers. You are the one who decides.",
    attitude: "You want to sort this out soon and are open to buying now. You answer questions willingly and briefly. You say yes when the salesperson has understood your need and made a clear offer with a next step.",
    concern: null,
    practicalQuestion: "Before you agree, ask one practical question about timing or how it works in practice. Ask it once, at a natural moment, and expect a clear answer.",
    plays: ["need", "fit", "value"],
  },
  price: {
    id: "price",
    name: "Daniel",
    title: "Says it is too expensive",
    difficulty: "medium",
    description: "Pushes back on the price. Find out what is behind it before offering anything.",
    who: "You run a business that could use what this company offers. You are interested, but careful with money.",
    attitude: "You are open to the idea but not yet convinced it is worth the money for you. You answer questions, but you do not volunteer much.",
    concern: {
      surface: "You say the price is too high",
      when: "Raise it when the salesperson mentions or you ask about the price, or when they push you to decide",
      hidden: "you are not yet sure the value fits your own situation, and part of the budget is someone else's to approve",
      settles: "the salesperson ties the value to what you told them about your situation, or offers a smaller first step that still solves your main problem. A discount alone, offered without asking why the price is a problem, does not settle it",
    },
    practicalQuestion: null,
    plays: ["too_expensive", "value"],
  },
  competitor: {
    id: "competitor",
    name: "Priya",
    title: "Has another offer",
    difficulty: "medium",
    description: "Says another supplier is cheaper. Ask what matters to them and show a difference that does.",
    who: "You run a business and are comparing suppliers for what this company offers. You already have an offer from another supplier.",
    attitude: "You are polite but comparing, and you mention the other offer to see how the salesperson reacts. You do not name the other supplier unless asked, and you give no details of their offer unless asked.",
    concern: {
      surface: "You say another supplier offered you something similar for less",
      when: "Raise it once the salesperson has made a recommendation or mentioned a price",
      hidden: "you want to know what difference would matter for you; price is not the only thing you care about, and you have one specific need the other offer does not clearly cover",
      settles: "the salesperson asks what matters most to you in the comparison and shows one relevant difference for that need, without running down the other supplier",
    },
    practicalQuestion: null,
    plays: ["competitor", "too_expensive"],
  },
  partner: {
    id: "partner",
    name: "Tom",
    title: "Needs to think it over with a partner",
    difficulty: "medium",
    description: "Wants to talk to a partner first. Find the partner's concern and agree a concrete next step.",
    who: "You run a business together with a partner who shares the decision with you. You are the one talking to this company.",
    attitude: "You like what you hear and are friendly, but you will not decide alone.",
    concern: {
      surface: "You say you need to think it over with your partner",
      when: "Raise it when the salesperson asks you to decide or proposes a next step to buy",
      hidden: "your partner worries about one specific thing: either the cost or the effort to get started (choose one and keep to it)",
      settles: "the salesperson finds out what your partner is worried about and agrees a concrete next step: material you can share with your partner, a call that includes your partner, or a set time to talk again",
    },
    practicalQuestion: null,
    plays: ["need_to_think", "someone_else_decides"],
  },
  not_now: {
    id: "not_now",
    name: "Noa",
    title: "Short answers, not now",
    difficulty: "hard",
    description: "Busy, sceptical, answers in a few words. Good open questions; a realistic win is an agreed follow-up time.",
    who: "You run a busy business. You left your details a while ago and have little time now.",
    attitude: "You are busy and sceptical. You answer in a few words. You open up only when the salesperson asks a good open question about your situation; closed or pushy questions get short or vague answers. You will not buy in this conversation; at best you agree to a specific time to talk again.",
    concern: {
      surface: "You say now is not a good time",
      when: "Say it early, in your first or second reply",
      hidden: "you had a poor experience with a similar supplier before, and the timing is bad for your business right now",
      settles: "the salesperson asks about it with genuine interest, acknowledges the bad experience without dismissing it, and proposes a specific, low-pressure time to talk again",
    },
    practicalQuestion: null,
    plays: ["not_now", "tried_failed"],
  },
};

export const personaTemplate = (id: string): PersonaTemplate | null =>
  (PRACTICE_PERSONA_IDS as readonly string[]).includes(id) ? PERSONA_TEMPLATES[id as PracticePersonaId] : null;

/** The persona templates in picker order. */
export const personaTemplates = (): PersonaTemplate[] => PRACTICE_PERSONA_IDS.map((id) => PERSONA_TEMPLATES[id]);

/**
 * The buyer's name for a stored persona: the snapshot's (sessions started since buyers have names), else the
 * template's (older snapshots have none; every snapshot has its template id).
 */
export const personaName = (p: Pick<PracticePersona, "templateId" | "name">): string =>
  p.name?.trim() || (personaTemplate(p.templateId)?.name ?? PERSONA_TEMPLATES.ready.name);

/** Most catalog items the buyer knows about. */
export const MAX_PERSONA_PRODUCTS = 30;

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

type CatalogLike = Pick<CatalogItem, "name" | "plainName" | "valueLine" | "description" | "active">;

/**
 * The persona sheet for one session, from the template and the seller's own material:
 * - the topic: the playbook's default opening topic in the session's language (null without one);
 * - the facts: the playbook's questions asked in chat ("What it asks"), each with the buyer's answer. The playbook
 *   stores an example QUESTION per question, not an example answer, so every value is null: the buyer gives a
 *   plausible answer of their own and keeps to it (the prompt says so); nothing is invented here;
 * - the products: the published catalog's active items, plain name and value sentence, never a price.
 */
export type PersonaInput = {
  account: { tradeName: string; tradeNameLocal?: Partial<Record<string, string>> | null };
  playbook: Playbook;
  catalog: readonly CatalogLike[] | null;
  language: string;
};

/** The playbook's questions the buyer knows the answer to ("What it asks"): what buildPersona turns into facts. */
export const personaQuestions = (playbook: Pick<Playbook, "fields">) =>
  playbook.fields.filter((f) => !isReservedFieldKey(f.key) && !isOrderFormField(f) && clean(f.label));

/** The seller's own material every buyer gets: the company name, the topic, the questions and the products. */
function sellerMaterial(input: PersonaInput, answers: Readonly<Record<string, string>> = {}) {
  const lang = isLocale(input.language) ? input.language : "en";
  const company = clean(input.account.tradeNameLocal?.[input.language]) || input.account.tradeName;
  const opener = readOpener(input.playbook.opener);
  const topicText = opener.topics[opener.defaultTopic];
  const topic = topicText ? textIn(topicText, lang) || clean(topicText.en) || clean(topicText.he) || null : null;
  const facts: PersonaFact[] = personaQuestions(input.playbook)
    .map((f) => ({ label: clean(f.label), value: clean(answers[f.key]) || null, ...(clean(f.hint) ? { hint: clean(f.hint) } : {}) }));
  const products = (input.catalog ?? [])
    .filter((i) => i.active)
    .map((i) => ({ name: clean(i.plainName) || clean(i.name), value: clean(i.valueLine) || clean(i.description) || null }))
    .filter((p) => p.name)
    .slice(0, MAX_PERSONA_PRODUCTS);
  return { company, topic, facts, products };
}

export function buildPersona(template: PersonaTemplate, input: PersonaInput): PracticePersona {
  const { company, topic, facts, products } = sellerMaterial(input);
  return {
    templateId: template.id,
    name: template.name,
    title: template.title,
    difficulty: template.difficulty,
    company,
    topic,
    who: template.who,
    facts,
    products,
    attitude: template.attitude,
    concern: template.concern,
    practicalQuestion: template.practicalQuestion,
    plays: template.plays,
    language: input.language,
  };
}

/** A company buyer as the persona builder reads it (a practice_buyers row, or the analysis stage's proposal). */
export type CompanyBuyerLike = Pick<PracticeBuyer, "id" | "name" | "look" | "title" | "description" | "difficulty" | "sheet">;

/**
 * A company buyer's persona sheet (lib/practice/company-buyers.ts), the same shape as a platform buyer's, so the
 * chat turn, the voice profile, the judge and the pages read it unchanged: "Who you are" is the sheet's `who` and
 * `situation`; the facts are the playbook's questions WITH this buyer's answers (a question without one keeps the
 * "decide a plausible answer" line); attitude, concern, practical question and plays as written; topic and products
 * from the playbook and catalog, as for the platform buyers.
 */
export function buildCompanyPersona(buyer: CompanyBuyerLike, input: PersonaInput): PracticePersona {
  const s = buyer.sheet;
  const { company, topic, facts, products } = sellerMaterial(input, s.answers ?? {});
  return {
    templateId: COMPANY_TEMPLATE_ID,
    buyerId: buyer.id,
    look: buyer.look,
    description: clean(buyer.description),
    goodOutcome: s.goodOutcome,
    name: clean(buyer.name),
    title: clean(buyer.title),
    difficulty: buyer.difficulty,
    company,
    topic,
    who: [clean(s.who), clean(s.situation)].filter(Boolean).join(" "),
    facts,
    products,
    attitude: clean(s.attitude),
    concern: s.concern,
    practicalQuestion: s.practicalQuestion,
    plays: s.plays,
    language: input.language,
  };
}

/** Either kind of buyer → the session's persona snapshot (the one builder every session start goes through). */
export function buildBuyerPersona(
  buyer: { kind: "platform"; template: PersonaTemplate } | { kind: "company"; buyer: CompanyBuyerLike }, input: PersonaInput,
): PracticePersona {
  return buyer.kind === "platform" ? buildPersona(buyer.template, input) : buildCompanyPersona(buyer.buyer, input);
}
