/**
 * The practice buyers eval's fixture company (scripts/eval-practice-buyers.ts): "Clearline", a made-up seller of
 * online booking, reminders and deposits for appointment businesses (clinics, salons, workshops), category-neutral
 * (not the pilot's category). Its corpus is in ./corpus (a website of three pages, a product sheet, a price list and
 * three short call transcripts with different buyers and objections, about 3,200 words); its playbook, catalog and
 * approved facts are below. Every name, company and number is invented. `PRIVACY_NAMES` are the people and companies
 * the corpus names: a proposed buyer that names one of them is dropped (lib/practice/buyers-stage.ts namesIn).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`./corpus/${name}`, import.meta.url)), "utf8");

export const FIXTURE_TRADE_NAME = "Clearline";
export const FIXTURE_WEBSITE = "https://clearline.example";

/** The website's pages as the website reader stores them: one section per page, locator = the path. */
export function websitePages(): { path: string; heading: string | null; text: string }[] {
  return read("website.md").split(/^# (?=\/)/m).filter((p) => p.trim()).map((block) => {
    const [first, ...rest] = block.split("\n");
    const lines = rest.join("\n").trim();
    const heading = /^## (.+)$/m.exec(lines)?.[1]?.trim() ?? null;
    return { path: first.trim(), heading, text: lines.replace(/^## .+\n+/, "").trim() };
  });
}

/** Uploaded documents (Markdown files: the file reader splits them by heading). */
export function documents(): { name: string; text: string }[] {
  return [
    { name: "Clearline product sheet.md", text: read("product-sheet.md") },
    { name: "Clearline price list 2026.md", text: read("price-list.md") },
  ];
}

/** Call transcripts ("mm:ss Rep: …" lines; the buyer is "Buyer"). */
export function calls(): { title: string; rep: string; callDate: string; text: string }[] {
  return [
    { title: "Discovery call: physiotherapy practice, two clinics", rep: "Ben", callDate: "2026-10-06", text: read("call-1-clinic.txt") },
    { title: "Trial follow-up: hair salon, one location", rep: "Ben", callDate: "2026-10-14", text: read("call-2-salon.txt") },
    { title: "First call: repair workshop, two sites", rep: "Ben", callDate: "2026-10-21", text: read("call-3-workshop.txt") },
  ];
}

/** People and companies the corpus names (customers, callers): never in a proposed buyer's who or situation. */
export const PRIVACY_NAMES = ["Marta", "Jordan", "Greg", "Ben", "Studio Nine", "Kessler Auto", "Harbour Physio", "Studio Lumen", "Northgate Tutoring", "Ridgeway Motors"];

export function fixturePlaybook(): Playbook {
  return {
    ...defaultPlaybook(FIXTURE_TRADE_NAME, 1000),
    goal: "Help appointment businesses that asked to hear from Clearline: find out how they book today, how many locations and staff they have and what goes wrong, then send the order form or book a setup call.",
    fields: [
      { key: "locations", label: "Number of locations", stage: "before_quote", hint: "Whole number", example: "How many locations take appointments?" },
      { key: "staff", label: "People taking appointments", stage: "before_quote", hint: "Whole number", example: "How many people take appointments across your locations?" },
      { key: "booking_today", label: "How they book today", stage: "optional", example: "How do customers book with you today?" },
      { key: "no_shows", label: "How often customers do not show up", stage: "optional", example: "How often does a customer not show up?" },
      { key: "decides", label: "Who decides", stage: "optional", example: "Who else would be involved in deciding?" },
      { key: "company_name", label: "Company name", stage: "before_order_form" },
      { key: "invoice_email", label: "Invoice email", stage: "before_order_form" },
    ],
    objections: [
      { objection: "It's too expensive for a business our size.", answer: "Ask whether it is the amount or the doubt that it pays back; then tie it to their own no-shows: one prevented no-show a month usually covers a location." },
      { objection: "We already use a free booking tool.", answer: "Ask what the free tool does not do for them; deposits, reminders with a confirm link and the waiting list are where the money is." },
      { objection: "My staff won't use new software.", answer: "Clearline only does bookings; staff see their day on the phone app, customers enter their own details, and we train the front desk in one session." },
    ],
    opener: {
      topics: [{ en: "online booking for your business" }, { en: "cutting no-shows with reminders and deposits" }],
      defaultTopic: 0,
      question: { en: "How do customers book with you today?" },
    },
  };
}

/** The published catalog (no prices on items: prices are in the price list). */
export const CATALOG = [
  {
    sku: "CL-BOOK", name: "Clearline Booking", kind: "service", unit: "site", description: "The online booking calendar for one location.",
    plainName: "online booking for one location", valueLine: "Customers book free slots themselves, day or night, and your team sees one calendar.",
  },
  {
    sku: "CL-REMIND", name: "Text reminders", kind: "service", unit: "site", description: "Reminders by text and email, 500 texts per month.",
    plainName: "booking reminders", valueLine: "Fewer empty slots: customers confirm or move their booking from a text the day before.",
  },
  {
    sku: "CL-SETUP", name: "Setup and import", kind: "service", unit: "site", description: "Setup, import of existing bookings and front desk training.",
    plainName: "setup and import", valueLine: "We move your existing bookings over and train your front desk, so you are live in a week.",
  },
] as const;

/** Approved facts (as a first analysis would have found them, approved by the seller). */
export const FACTS = [
  { topic: "Product", statement: "Clearline is online booking, reminders and deposits for appointment businesses." },
  { topic: "Reminders", statement: "Reminders go out by text and email the day before and two hours before, with a link to confirm or move." },
  { topic: "Deposits", statement: "Deposits can be switched on for chosen services only, with the business's own cancellation window." },
  { topic: "Setup", statement: "Existing bookings and customers are imported from most booking tools and spreadsheets in one or two working days." },
  { topic: "Setup", statement: "Most businesses are live in about a week." },
  { topic: "Contracts", statement: "Monthly plans can be cancelled with 30 days' notice." },
  { topic: "Ideal customer", statement: "Clearline works best for businesses with two to twenty people taking appointments in one to ten locations." },
  { topic: "Value", statement: "Businesses that switch on reminders usually see no-shows fall by about half within two months." },
];
