/**
 * Company A (made up): "Clearline", online booking, reminders and deposits for appointment businesses. English; a sale
 * ends in an order form. Based on the fixture corpus of the removed practice-buyers eval (commit 00be0fd,
 * scripts/eval-practice-buyers/corpus), with an FAQ page, an owner's note and the traps of the answer key added.
 * Sources: website (4 pages), product sheet (.md), price sheet (.csv), owner's note, 3 call transcripts.
 */
import { fixtureDir, type FixtureCompany } from "../seed";

export const COMPANY_A: FixtureCompany = {
  id: "a",
  tradeName: "Clearline",
  market: "US",
  currency: "USD",
  languages: ["en"],
  timezone: "America/New_York",
  dir: fixtureDir("company-a"),
  sources: [
    {
      key: "website", kind: "website", host: "clearline.example",
      pages: [
        { path: "/", file: "website/index.html" },
        { path: "/how-it-works", file: "website/how-it-works.html" },
        { path: "/customers", file: "website/customers.html" },
        { path: "/faq", file: "website/faq.html" },
      ],
    },
    { key: "product-sheet", kind: "file", file: "product-sheet.md", name: "Clearline product sheet.md", type: "text/markdown" },
    { key: "price-sheet", kind: "file", file: "price-sheet.csv", name: "Clearline prices 2026.csv", type: "text/csv" },
    { key: "owner-note", kind: "note", file: "owner-note.txt", title: "Two rules from the owner" },
    { key: "call-1", kind: "call", file: "call-1.txt", title: "Call: physiotherapy practice, two clinics", rep: "Ben" },
    { key: "call-2", kind: "call", file: "call-2.txt", title: "Call: hair salon on the trial", rep: "Ben" },
    { key: "call-3", kind: "call", file: "call-3.txt", title: "Call: repair workshop, two sites", rep: "Ben" },
  ],
};
