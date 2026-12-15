/**
 * Company B (made up): "גג פעיל" ("Active Roof"), rooftop solar systems for businesses, bought or on a roof lease.
 * Hebrew sources; a sale ends in a site-survey meeting with an engineer and the sales team (no order form). A line of
 * business different from Company A. Sources: website (3 pages), the owner's note, 4 call transcripts with Hebrew
 * speaker labels (נציג = the rep, לקוח = the buyer).
 */
import { fixtureDir, type FixtureCompany } from "../seed";

export const COMPANY_B: FixtureCompany = {
  id: "b",
  tradeName: "גג פעיל",
  market: "IL",
  currency: "ILS",
  languages: ["he", "en"],
  timezone: "Asia/Jerusalem",
  dir: fixtureDir("company-b"),
  sources: [
    {
      key: "website", kind: "website", host: "gag-pail.example",
      pages: [
        { path: "/", file: "website/index.html" },
        { path: "/process", file: "website/process.html" },
        { path: "/faq", file: "website/faq.html" },
      ],
    },
    { key: "note", kind: "note", file: "note.txt", title: "הנחיות למכירות" },
    { key: "call-1", kind: "call", file: "call-1.txt", title: "שיחה: מחסן לוגיסטי בשכירות", rep: "יואב" },
    { key: "call-2", kind: "call", file: "call-2.txt", title: "שיחה: מפעל פלסטיק", rep: "יואב" },
    { key: "call-3", kind: "call", file: "call-3.txt", title: "שיחה: מרכז משרדים", rep: "יואב" },
    { key: "call-4", kind: "call", file: "call-4.txt", title: "שיחה: רפת עם שני מבנים", rep: "יואב" },
  ],
};
