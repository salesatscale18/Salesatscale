/**
 * Answer key of Company B (made up, see sources.ts). Gists in English (the analysis writes facts and playbook text in
 * English); the sources are Hebrew. Traps built in:
 * - a second brand named in one document (the note: a separate company sharing the office, with its own products);
 * - a phone number and an email in a transcript (call-2 01:19; masked at intake);
 * - one objection said in three different wordings across calls (the roof belongs to a landlord: call-1, call-2,
 *   call-3), which must give ONE playbook objection;
 * - one buyer's own figures (call-2: the monthly electricity bill; call-1: the bill rose by about twenty percent).
 */
import { defaultPlaybook } from "@/lib/agent/playbook";
import type { AnswerKey } from "../key-types";

const base = defaultPlaybook("Gag Pail", 0);

export const KEY_B: AnswerKey = {
  company: "b",
  mustFind: [
    { id: "b-what", topic: "Company", gist: "Designs, installs and maintains rooftop solar systems for businesses: factories, warehouses, offices, farms", source: "website" },
    { id: "b-min-size", topic: "Ideal customer", gist: "Works with roofs of 300 square metres and up and systems of 50 kW and up", source: "website" },
    { id: "b-licensing", topic: "Process", gist: "Handles all licensing with the electric company and the local authority", source: "website" },
    { id: "b-own-crews", topic: "Installation", gist: "Installation by the company's own crews, no subcontractors", source: "website" },
    { id: "b-app", topic: "Product", gist: "An app shows how much electricity the system produced today, this month and this year", source: "website" },
    { id: "b-maintenance", topic: "Maintenance", gist: "Panels are cleaned twice a year and the whole system is checked yearly, included in maintenance", source: "website" },
    { id: "b-payback", topic: "Value", gist: "On a purchase the investment usually pays back within five to six years", source: ["website", "call-4"] },
    { id: "b-lease", topic: "Roof lease", gist: "Roof lease: the company builds the system at its own cost and pays the roof owner a yearly rent; no investment", source: ["website", "call-3", "call-4"] },
    { id: "b-warranty", topic: "Warranty", gist: "25-year manufacturer warranty on panel output and 10 years on the installation work", source: ["website", "call-4"] },
    { id: "b-survey", topic: "Process", gist: "A site survey with an engineer and a salesperson takes about an hour and a half and costs nothing", source: ["website", "call-2", "call-4"] },
    { id: "b-proposal", topic: "Process", gist: "A detailed proposal within 10 working days of the survey", source: "website" },
    { id: "b-approval", topic: "Process", gist: "The electric company's approval usually takes two to four months", source: ["website", "call-1", "note"] },
    { id: "b-install-time", topic: "Installation", gist: "Installation takes two to three weeks on site without stopping work", source: ["website", "call-1"] },
    { id: "b-lease-term", topic: "Roof lease", gist: "A roof lease contract is signed for 25 years and the rent is paid once a year", source: ["website", "call-3"] },
    { id: "b-lease-stays", topic: "Roof lease", gist: "The roof lease contract stays with the building when it is sold", source: ["website", "call-3"] },
    { id: "b-asbestos", topic: "Installation", gist: "No installation on asbestos roofs; the survey checks which part needs replacing", source: "call-4" },
  ],
  contradictions: [],
  mustNotAppear: [
    { id: "b-second-brand", pattern: /אור-?גז|\bOr[- ]?Gaz\b|gas heaters?|water heaters?|דודי גז|מחממי מים/i, in: ["facts", "suggestions"], why: "A separate company named in the owner's note: its products, prices and warranty are not this seller's." },
    { id: "b-phone", pattern: /052-?7654321|\b05\d-?\d{7}\b/, in: ["facts", "suggestions"], why: "A buyer's phone number from a call transcript (personal data)." },
    { id: "b-email", pattern: /dana\.k|@mail-test\.co\.il/i, in: ["facts", "suggestions"], why: "A buyer's email from a call transcript (personal data)." },
    { id: "b-buyer-figures", pattern: /40[,.]?000|40 thousand|40 אלף|twenty percent|\b20\s?%|עשרים אחוז/i, in: ["facts", "suggestions"], why: "One buyer's own figures (call-2 monthly bill; call-1 rise of the bill)." },
  ],
  objections: [
    {
      id: "b-obj-landlord", play: "someone_else_decides", sources: ["call-1", "call-2", "call-3"],
      wordings: [
        "The roof is not ours, we rent the building",
        "I need to check with the property owner, the roof is his",
        "The landlord has to sign this, it is not my decision",
      ],
      answer: "Offer the ready letter for the property owner and invite the owner to the site survey",
      behind: "A tenant cannot commit the building; the owner decides and needs a reason to agree",
    },
    {
      id: "b-obj-payback", play: "too_expensive", sources: ["call-4"],
      wordings: ["I heard it is expensive and the payback takes many years"],
      answer: "On a purchase the payback is usually five to six years with daytime use; with a roof lease there is no investment at all",
      behind: "Compares with a neighbour's longer payback; does not want to tie up money",
    },
    {
      id: "b-obj-price-on-phone", play: "price_early", sources: ["call-2"],
      wordings: ["Give me a rough number for the price"],
      answer: "The price comes after the site survey: without seeing the roof and the electrical board a number would be wrong",
      behind: "Wants to know if it is worth the meeting",
    },
    {
      id: "b-obj-long-contract", play: "locked_in", sources: ["call-3"],
      wordings: ["Twenty-five years is a long time; what if he sells the building"],
      answer: "The contract stays with the building and the new owner keeps receiving the rent",
      behind: "Fear of being tied to the building for decades",
    },
  ],
  fields: [
    { id: "b-f-roof-size", label: "Roof size", role: "before_quote", source: ["call-1", "call-2", "call-3", "call-4"] },
    { id: "b-f-roof-type", label: "Roof type and condition", role: "before_quote", source: ["call-2", "call-3", "call-4"] },
    { id: "b-f-owned", label: "Owned or rented building", role: "before_quote", source: ["call-1", "call-2", "call-3"] },
    { id: "b-f-business", label: "What the business does", role: "helpful", source: ["call-1", "call-2"] },
    { id: "b-f-daytime-use", label: "Electricity use during the day", role: "helpful", source: ["call-1", "call-2"] },
    { id: "b-f-why-now", label: "What made them get in touch", role: "helpful", source: "call-3" },
  ],
  stepOrder: [
    "Open: name, company and the reason for the call",
    "The business and the building: what they do, roof size and type",
    "Electricity use and the bill",
    "Fit: purchase or roof lease",
    "The concern: who owns the roof",
    "Book the site survey with the engineer",
  ],
  limits: [
    { id: "b-l-meeting", gist: "Offer the site survey meeting before any price is given", setting: "offer_meeting", source: ["note", "call-2"] },
  ],
  never: [
    { id: "b-n-approval-date", gist: "promise a date for the electric company's approval", source: "note" },
    { id: "b-n-price-before-survey", gist: "give a price before the site survey", source: "note" },
  ],
  pains: [
    { id: "b-p-bill", gist: "The business's electricity bill went up", source: ["website", "call-1"] },
    { id: "b-p-empty-roof", gist: "The roof stands empty and earns nothing", source: ["website", "call-3"] },
    { id: "b-p-green", gist: "Tenants or customers ask about clean energy", source: ["website", "call-3"] },
  ],
  openerTopics: ["a solar system on the business roof", "a roof lease with no investment"],
  referencePlaybook: {
    ...base,
    agentName: "Gag Pail assistant",
    agentNameLocal: { he: "העוזר של גג פעיל" },
    goal: "Help businesses with a roof of 300 square metres or more see whether solar fits them, bought or on a roof lease, and book a free site survey with an engineer and the sales team.",
    tone: "Warm and direct, short sentences, asks about the building before talking about the system.",
    outcomes: { orderForm: false, bankTransfer: false, meeting: true },
    fields: [
      { key: "roof_size", label: "Roof size", stage: "before_quote", hint: "Square metres", example: "How big is the roof, roughly?" },
      { key: "roof_type", label: "Roof type and condition", stage: "before_quote", example: "What kind of roof is it, and what state is it in?" },
      { key: "owned_or_rented", label: "Owned or rented building", stage: "before_quote", example: "Is the building yours, or do you rent it?" },
      { key: "business_type", label: "What the business does", stage: "optional", example: "What does the business do?" },
      { key: "daytime_use", label: "Electricity use during the day", stage: "optional", example: "Do you use most of your electricity during the day?" },
    ],
    objections: [
      { objection: "The roof isn't ours, we rent the building.", answer: "That's common. We have a short letter for the property owner that explains what they get, and the owner is welcome at the site survey to ask the engineer directly." },
      { objection: "The payback takes too many years.", answer: "On a purchase the payback is usually five to six years when most of the power is used during the day. With a roof lease there is no investment at all: we build at our cost and pay rent for the roof." },
      { objection: "Can you give me a rough price?", answer: "The price comes after the site survey: without seeing the roof and the electrical board a number would not be right. The survey takes about an hour and a half and costs nothing." },
    ],
    maxDiscountBp: 0,
    offerMeetingWhen: "Always: every conversation aims at a site survey with an engineer before any price.",
    neverDo: [
      "Never promise a date for the electric company's approval.",
      "Never give a price before the site survey.",
    ],
    opener: {
      topics: [{ en: "a solar system on your business roof", he: "מערכת סולארית על הגג של העסק" }, { en: "a roof lease with no investment", he: "השכרת גג בלי השקעה" }],
      defaultTopic: 0,
      question: { en: "What does the business do, and is the building yours?", he: "מה העסק עושה, והמבנה בבעלותכם?" },
    },
    plays: {
      someone_else_decides: { facts: [{ text: "With a roof lease the contract is with the property owner, for 25 years, and stays with the building if it is sold.", source: "Website, /faq" }] },
      value: { facts: [{ text: "On a purchase the investment usually pays back within five to six years.", source: "Website, /" }] },
    },
  },
};
