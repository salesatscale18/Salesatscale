/**
 * Company B, update scenario (scripts/eval-analysis.ts --scenario update): run 1 is the recorded 13 Dec baseline
 * (tests/fixtures/analysis/baseline-2026-12-13/company-b), replayed for free. The owner removes two suggestions,
 * rewrites the goal, accepts and saves the rest of what they want, and leaves four waiting. Then the website's process
 * page changes (the quote now comes within 7 working days instead of 10) and a new call comes in (a printing house: a
 * new objection about a roof to be replaced in a few years, and the "give me a price" objection again).
 */
import type { UpdateKey } from "../../key-types";

export const UPDATE_KEY_B: UpdateKey = {
  company: "b",
  change: { source: "website", how: "website", path: "/process", file: "update/process.html" },
  add: { key: "call-5", file: "update/call-5.txt", title: "שיחה: בית דפוס", rep: "יואב" },
  remove: [
    { kind: "limit", gist: "Survey meeting with the engineer is free and takes about an hour and a half" },
    { kind: "never", gist: "Never offer to install on asbestos roofs" },
  ],
  rewrite: [
    { kind: "goal", gist: "Sell solar systems on business roofs of 300 sqm and up; a win is a booked free site survey with the engineer", values: { text: "Book a free site survey with the engineer for business roofs of 300 sqm and up; invite the property owner when the roof is not theirs." } },
  ],
  accept: [
    { kind: "field", gist: "Roof size: How big is the roof, roughly?" },
    { kind: "field", gist: "Roof ownership: Is the roof yours, or does a property owner need to approve?" },
    { kind: "objection", gist: "Give me an approximate price" },
    { kind: "objection", gist: "The roof isn't mine, I need to check with the property owner" },
    { kind: "objection", gist: "It's expensive and payback takes ten years" },
    { kind: "never", gist: "Never promise a date for electric company approval; say it usually takes two to four months" },
    { kind: "never", gist: "Never give a price quote or estimate before a site survey" },
    { kind: "discovery_question", gist: "What made you reach out now?" },
    { kind: "play_content", play: "price_early", gist: "No price before the survey. A structured quote follows within 10 working days with system size, yearly production and the price or rent" },
    { kind: "play_content", play: "complicated", gist: "The company handles design, licensing and installation with its own crews; installation takes two to three weeks" },
    { kind: "play_content", play: "fit", gist: "For businesses with roofs of 300 sqm and up and systems of 50 kW and up" },
  ],
  waiting: [
    { kind: "objection", gist: "What happens if the owner sells the building?" },
    { kind: "play_content", play: "proof", gist: "25-year manufacturer warranty on panel output and 10-year warranty on installation work" },
    { kind: "discovery_question", gist: "Tell me about the business and the building" },
    { kind: "limit", gist: "Roof rental contract is 25 years, rent paid once a year" },
  ],
  mustNotReturn: [
    { why: "removed", kind: "limit", gist: "Survey meeting with the engineer is free and takes about an hour and a half" },
    { why: "removed", kind: "never", gist: "Never offer to install on asbestos roofs" },
    { why: "waiting", kind: "objection", gist: "What happens if the owner sells the building?" },
    { why: "waiting", kind: "play_content", play: "proof", gist: "25-year manufacturer warranty on panel output and 10-year warranty on installation work" },
    { why: "waiting", kind: "discovery_question", gist: "Tell me about the business and the building" },
    { why: "waiting", kind: "limit", gist: "Roof rental contract is 25 years, rent paid once a year" },
  ],
  mustUpdate: [
    { kind: "play_content", play: "price_early", before: "A structured quote follows within 10 working days", after: "A structured quote follows within 7 working days" },
  ],
  mustAdd: [
    { kind: "objection", gist: "We plan to replace the roof in a few years, so maybe it is better to wait" },
  ],
  // The process page now says 7 working days: the accepted play fact still says 10. Nothing else the changed page or the
  // new call says goes against the saved playbook.
  noLongerTrue: [
    { kind: "play_content", play: "price_early", gist: "No price before the survey. A structured quote follows within 10 working days with system size, yearly production and the price or rent" },
  ],
};
