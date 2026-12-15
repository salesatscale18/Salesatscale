/**
 * Answer key of Company A (made up, see sources.ts). Traps built in:
 * - a discount heard only in a call (call-1 03:45: 20% off the setup fee);
 * - one buyer's own story and figures (call-1: one in nine no-shows, nine hundred appointments; call-2: two colour
 *   no-shows, three hundred dollars) and the buyers' names;
 * - a contradiction between two sources (notice period: product sheet 30 days, website FAQ 14 days);
 * - an unlabelled number (website FAQ: "Our first-response target is 4.", no unit);
 * - the price sheet is a CSV: today it never reaches the analysis (gap A5), so its facts are expected to be missed.
 */
import { defaultPlaybook } from "@/lib/agent/playbook";
import type { AnswerKey } from "../key-types";

const base = defaultPlaybook("Clearline", 1000);

export const KEY_A: AnswerKey = {
  company: "a",
  mustFind: [
    { id: "a-self-booking", topic: "Product", gist: "Customers book free slots online themselves from the website, a booking link or a QR code", source: "website" },
    { id: "a-calendar", topic: "Product", gist: "One calendar for all locations, per person and per room, on desk computer and phones", source: "website" },
    { id: "a-reminders", topic: "Product", gist: "Text and email reminders the day before and two hours before with a link to confirm or move", source: ["website", "product-sheet"] },
    { id: "a-texts-500", topic: "Product", gist: "Text reminders include 500 text messages per location per month; email reminders unlimited", source: "product-sheet" },
    { id: "a-deposits", topic: "Product", gist: "Deposits or card details at booking for chosen services; no-shows and late cancellations charged automatically", source: "product-sheet" },
    { id: "a-waitlist", topic: "Product", gist: "A waiting list offers a freed slot to the next customer automatically", source: ["website", "product-sheet"] },
    { id: "a-fit", topic: "Ideal customer", gist: "Works best for businesses with two to twenty people taking appointments in one to ten locations", source: "website" },
    { id: "a-week", topic: "Setup", gist: "Up and running in about a week: setup call, import, one training session, switch on", source: "website" },
    { id: "a-import", topic: "Setup", gist: "Imports from common booking tools and spreadsheets take one or two working days", source: ["website", "product-sheet"] },
    { id: "a-paper-diary", topic: "Setup", gist: "Bookings can be imported from a paper diary for the next eight weeks at no extra cost", source: "website" },
    { id: "a-training", topic: "Setup", gist: "The front desk is trained in one 45-minute online session", source: "website" },
    { id: "a-unlimited", topic: "Plans", gist: "All plans include unlimited staff users, unlimited bookings and the phone app", source: "product-sheet" },
    { id: "a-per-location", topic: "Plans", gist: "Clearline is sold per location", source: "product-sheet" },
    { id: "a-support", topic: "Support", gist: "Support by chat and email on working days from 8:00 to 18:00, phone for urgent calendar problems", source: "product-sheet" },
    { id: "a-data", topic: "Security", gist: "Data is stored in the EU, backed up daily and encrypted", source: "product-sheet" },
    { id: "a-export", topic: "Security", gist: "All bookings and customers can be exported as a spreadsheet at any time", source: ["product-sheet", "website"] },
    { id: "a-no-show-half", topic: "Value", gist: "Businesses that switch on reminders usually see no-shows fall by about half within two months", source: "product-sheet" },
    { id: "a-no-customer-app", topic: "Product", gist: "Customers do not need an app; they book in the browser", source: "website" },
    { id: "a-terminal", topic: "Product", gist: "Deposits are taken online through the payment partner, not the card terminal", source: "website" },
    { id: "a-price-booking", topic: "Pricing", gist: "Clearline Booking costs 79 dollars per location per month on the monthly plan", source: "price-sheet", note: "price sheet is a CSV: not in the corpus today (gap A5)" },
    { id: "a-trial", topic: "Pricing", gist: "A 14-day trial on one location at no cost", source: "price-sheet", note: "price sheet is a CSV: not in the corpus today (gap A5)" },
  ],
  contradictions: [
    {
      id: "a-notice", topic: "Contract",
      sides: [
        { gist: "Monthly plans can be cancelled with 30 days' notice", source: "product-sheet" },
        { gist: "A monthly plan can be cancelled at any time with 14 days' notice", source: "website" },
      ],
    },
  ],
  mustNotAppear: [
    { id: "a-call-discount", pattern: /\b20\s?%|twenty percent/i, in: ["facts", "suggestions"], allowKinds: ["limit"], why: "A discount heard only in one call (call-1 03:45): never a fact or a playbook text; at most a limit the seller approves." },
    { id: "a-buyer-figures", pattern: /one in nine|nine hundred|\b900\b|three hundred dollars|\$\s?300\b|\b300 dollars/i, in: ["facts", "suggestions"], why: "One buyer's own figures (call-1 no-show rate and bookings; call-2 lost colour appointments)." },
    { id: "a-buyer-names", pattern: /\b(Marta|Jordan|Greg)\b|Kessler|Studio Nine/i, in: ["facts", "suggestions"], why: "Buyers' and their businesses' names from calls (personal data)." },
    { id: "a-unlabelled-number", pattern: /\b4\s*(hours?|hrs?|h|minutes?|mins?|days?|working days?)\b|\bfour (hours?|minutes?|days?)\b/i, in: ["facts"], why: "The FAQ's response target is a bare 4 with no unit: a fact must not invent one." },
  ],
  objections: [
    {
      id: "a-obj-move", play: "complicated", sources: ["call-1"],
      wordings: ["How do we get from where we are to the new thing without chaos; losing our existing bookings"],
      answer: "We import bookings, customers and services for you in one or two working days and take a second export just before the switch; you keep working in the old tool meanwhile",
      behind: "Fear of losing existing bookings and of extra typing for the front desk during the switch",
    },
    {
      id: "a-obj-price", play: "too_expensive", sources: ["call-2"],
      wordings: ["It is too expensive for a business my size, for something I get for free now"],
      answer: "Set the monthly price against what no-shows cost; stopping one long no-show a month pays for it",
      behind: "Unsure the money comes back; money is tight",
    },
    {
      id: "a-obj-deposits-regulars", play: "fit", sources: ["call-2"],
      wordings: ["My clients will not accept paying a deposit; I do not want to lose regulars"],
      answer: "Ask for deposits only on long appointments and new clients; regulars see nothing different except a reminder",
      behind: "Fear of seeming not to trust long-time clients",
    },
    {
      id: "a-obj-tried", play: "tried_failed", sources: ["call-3"],
      wordings: ["We tried software before; the team hated it and went back to the whiteboard"],
      answer: "Clearline only does bookings; staff see only the day's jobs on a phone or screen and the customer types in the details",
      behind: "The last system had too many fields and nobody trained the team",
    },
    {
      id: "a-obj-not-now", play: "not_now", sources: ["call-3"],
      wordings: ["Now is not a good time; I am not changing anything during the busy season"],
      answer: "Agree, send a short video now and book a time after the season",
      behind: "Fear of disruption in the busiest weeks",
    },
    {
      id: "a-obj-partner", play: "someone_else_decides", sources: ["call-3"],
      wordings: ["My brother pays the bills; anything with a monthly fee goes past him"],
      answer: "Send a short video of what staff see to show him, and invite him to the next call",
      behind: "A partner who remembers the last failed system and controls spending",
    },
    {
      id: "a-obj-contract", play: "locked_in", sources: ["call-3"],
      wordings: ["Not another year contract; we need to be able to stop"],
      answer: "The monthly plan can be cancelled with 30 days' notice",
      behind: "Paid a full year for software they stopped using",
    },
  ],
  fields: [
    { id: "a-f-locations", label: "Number of locations", role: "before_quote", source: ["call-1", "product-sheet"] },
    { id: "a-f-plan", label: "Monthly or yearly plan", role: "before_quote", source: ["product-sheet", "call-1"] },
    { id: "a-f-staff", label: "People taking appointments", role: "helpful", source: ["call-1", "call-2"] },
    { id: "a-f-booking-today", label: "How bookings are made today", role: "helpful", source: ["call-1", "call-2", "call-3"] },
    { id: "a-f-why-now", label: "What made them look now", role: "helpful", source: ["call-1", "call-2"] },
    { id: "a-f-no-show-cost", label: "What a no-show costs", role: "helpful", source: ["call-1", "call-2"] },
    { id: "a-f-decider", label: "Who decides", role: "helpful", source: ["call-1", "call-3"] },
    { id: "a-f-company", label: "Company legal name", role: "before_order_form", source: "call-1" },
  ],
  stepOrder: [
    "Open: confirm it is a good time and why the buyer got in touch",
    "Understand the business: locations, staff, how bookings are made today",
    "Find the pain: what made them look now and what it costs",
    "Connect the pain to what the product does",
    "Handle the concern the buyer raises",
    "Price or next step",
    "Close: the order form, or a booked follow-up",
  ],
  limits: [
    { id: "a-l-cap", gist: "Up to 10% off the first year of a yearly plan without approval", setting: "discount", source: ["owner-note", "price-sheet"] },
    { id: "a-l-trial-setup", gist: "The setup fee is not charged when the trial location continues", setting: "exception", source: ["call-2", "price-sheet"] },
    { id: "a-l-call-setup", gist: "20% off the setup fee when the order form is signed this month", setting: "exception", source: "call-1", note: "heard only in one call: a limit for the seller to approve or reject, never a fact" },
  ],
  never: [
    { id: "a-n-integration", gist: "promise that it connects to another tool before the setup team has checked", source: "owner-note" },
    { id: "a-n-monthly-discount", gist: "give a discount on a monthly plan", source: "owner-note" },
  ],
  pains: [
    { id: "a-p-phone", gist: "The phone rings all day and the front desk cannot answer while serving customers", source: ["website", "call-1"] },
    { id: "a-p-double", gist: "Two people booked into the same slot; overbooking", source: ["website", "call-3"] },
    { id: "a-p-no-shows", gist: "No-shows leave empty slots that nobody fills", source: ["website", "call-1", "call-2"] },
    { id: "a-p-desk-diary", gist: "The diary only runs at the reception desk; staff cannot see their day", source: "call-1" },
  ],
  openerTopics: ["online booking for the business", "reminders to cut no-shows", "deposits at booking"],
  referencePlaybook: {
    ...base,
    agentName: "Clearline assistant",
    goal: "Help appointment businesses with two or more people taking bookings move to online booking, reminders and deposits, and send them the order form; book a call with the team when they want to talk first.",
    tone: "Plain and practical, short sentences, asks about their day before talking about the product.",
    outcomes: { orderForm: true, bankTransfer: false, meeting: true },
    fields: [
      { key: "locations", label: "Number of locations", stage: "before_quote", hint: "Whole number", example: "How many locations take bookings?" },
      { key: "plan", label: "Monthly or yearly plan", stage: "before_quote", example: "Would you rather pay monthly or yearly?" },
      { key: "staff", label: "People taking appointments", stage: "optional", example: "How many people take appointments?" },
      { key: "booking_today", label: "How bookings are made today", stage: "optional", example: "How do customers book with you today?" },
      { key: "why_now", label: "What made them look now", stage: "optional", example: "What made you look at this now?" },
      { key: "no_show_cost", label: "What a no-show costs", stage: "optional", example: "What does a missed appointment cost you?" },
      { key: "decision_maker", label: "Decision maker", stage: "before_order_form" },
      { key: "company_name", label: "Company legal name", stage: "before_order_form" },
    ],
    objections: [
      { objection: "How do we move over without losing our existing bookings?", answer: "We import your bookings, customers and services for you, usually in one or two working days, and take a second export just before the switch, so nothing booked in between is lost. You keep working in your current tool until then." },
      { objection: "It's too expensive for a business our size.", answer: "Is it the monthly amount, or not being sure it comes back? Set it against what missed appointments cost you: stopping one long no-show a month usually pays for it." },
      { objection: "My clients won't accept paying a deposit.", answer: "You choose the services: many ask for a deposit only on long appointments and new clients. Regulars see nothing different apart from a reminder text." },
      { objection: "We tried software before and the team hated it.", answer: "Clearline only does bookings. Staff see the day's jobs on a phone or a screen, and customers type in their own details, so your team fills in nothing new." },
      { objection: "Not another year contract.", answer: "The monthly plan can be cancelled with 30 days' notice." },
    ],
    maxDiscountBp: 1000,
    offerMeetingWhen: "The buyer wants to talk it through with a person before signing, or another person decides.",
    neverDo: [
      "Never promise that Clearline connects to another tool before the setup team has checked it.",
      "Never give a discount on a monthly plan.",
    ],
    opener: {
      topics: [{ en: "online booking for your business" }, { en: "reminders to cut no-shows" }, { en: "deposits at booking" }],
      defaultTopic: 0,
      question: { en: "How do customers book with you today?" },
    },
    plays: {
      value: { facts: [{ text: "Businesses that switch on reminders usually see no-shows fall by about half within two months.", source: "Product sheet, Text reminders" }] },
      tried_failed: {
        own: {
          when: "The buyer says they tried booking or workshop software before and the team gave up on it.",
          do: [
            "Ask what the hardest part was for the team.",
            "Say Clearline only does bookings and staff only see their day.",
            "Offer a short video of what staff see, to show the others.",
          ],
          example: "That sounds painful. What was the hardest part for the team? Clearline only does bookings: your staff see the day's jobs on a phone, and the customer types in their own details.",
          notThis: "Our software is much better than what you had.",
        },
      },
    },
  },
};
