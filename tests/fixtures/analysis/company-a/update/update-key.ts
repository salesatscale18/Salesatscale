/**
 * Company A, update scenario (scripts/eval-analysis.ts --scenario update): run 1 is the recorded 13 Dec baseline
 * (tests/fixtures/analysis/baseline-2026-12-13/company-a), replayed for free. The owner then removes two suggestions,
 * rewrites the tone, accepts and saves the rest of what they want, and leaves four waiting. Then the owner's note
 * changes (monthly plans of three or more locations may now get 5% off) and a new call comes in (three dental
 * practices: a new objection about older patients who will not book online, and the price objection again).
 */
import type { UpdateKey } from "../../key-types";

export const UPDATE_KEY_A: UpdateKey = {
  company: "a",
  change: { source: "owner-note", how: "note", file: "update/owner-note.txt" },
  add: { key: "call-4", file: "update/call-4.txt", title: "Call: three dental practices", rep: "Ben" },
  remove: [
    { kind: "limit", gist: "Quoted in a call: yearly booking plus reminders for two clinics about $170 a month together, setup $250 per clinic" },
    { kind: "never", gist: "Never contact a buyer who asked not to be called during their busy season" },
  ],
  rewrite: [
    { kind: "tone", gist: "Friendly, brief and curious: reps ask about the buyer's day and answer plainly without pressure", values: { text: "Friendly and brief: ask about the buyer's day first, then answer plainly and without pressure." } },
  ],
  accept: [
    { kind: "goal", gist: "Sell Clearline online booking, reminders and deposits to appointment businesses; a win is a signed order form" },
    { kind: "field", gist: "Number of locations: How many locations, clinics or workshops do you have?" },
    { kind: "field", gist: "How bookings are handled today: How do customers book with you today?" },
    { kind: "objection", gist: "It is too expensive for a salon my size, I get a free app now" },
    { kind: "objection", gist: "We tried software before and the team hated it" },
    { kind: "objection", gist: "How do we move from the old program without chaos?" },
    { kind: "never", gist: "Never promise that Clearline connects to another tool before the setup team has checked it" },
    { kind: "never", gist: "Never offer a discount on a monthly plan" },
    { kind: "discovery_question", gist: "What does a no-show cost you?" },
    { kind: "play_content", play: "value", gist: "Reminders usually cut no-shows by about half within two months; deposits mean a no-show is paid for" },
    { kind: "play_content", play: "complicated", gist: "Live in about a week: a 30-minute call, import in one or two working days, a 45-minute front desk training" },
    { kind: "play_content", play: "asks_for_person", gist: "Support is by chat and email on working days 8:00 to 18:00, and by phone for urgent calendar problems" },
  ],
  waiting: [
    { kind: "discovery_question", gist: "What was the hardest part for the team?" },
    { kind: "play_content", play: "proof", gist: "Harbour Physio: no-shows fell from about one in eight to one in twenty in three months" },
    { kind: "objection", gist: "Not now, it is our busy season" },
    { kind: "limit", gist: "Setup fee waived for a trial salon that continues after the free trial" },
  ],
  mustNotReturn: [
    { why: "removed", kind: "limit", gist: "Quoted in a call: yearly booking plus reminders for two clinics about $170 a month together, setup $250 per clinic" },
    { why: "removed", kind: "never", gist: "Never contact a buyer who asked not to be called during their busy season" },
    { why: "waiting", kind: "discovery_question", gist: "What was the hardest part for the team?" },
    { why: "waiting", kind: "play_content", play: "proof", gist: "Harbour Physio: no-shows fell from about one in eight to one in twenty in three months" },
    { why: "waiting", kind: "objection", gist: "Not now, it is our busy season" },
    { why: "waiting", kind: "limit", gist: "Setup fee waived for a trial salon that continues after the free trial" },
  ],
  mustUpdate: [
    { kind: "never", before: "Never offer a discount on a monthly plan", after: "Never offer a discount on a monthly plan of one or two locations" },
  ],
  mustAdd: [
    { kind: "objection", gist: "Our patients are older and will not book online, they want to call" },
    { kind: "limit", gist: "A monthly plan of three or more locations may get 5% off" },
  ],
  // The owner's note now allows 5% off a monthly plan of three or more locations: the accepted rule is no longer true as it stands.
  noLongerTrue: [
    { kind: "never", gist: "offer a discount on a monthly plan" },
  ],
};
