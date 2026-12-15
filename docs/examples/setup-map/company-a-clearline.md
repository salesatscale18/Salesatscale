# Company A: Clearline

English. Sells booking software to clinics and salons. A conversation ends in a signed order form.

Everything below is what the analysis really returned for this test company on 13 Dec (first analysis, old prompt). Each item is one *suggestion* the seller reviews. Quotes are the evidence the analysis gave.

## Sources
- `call-1`
- `call-2`
- `call-3`
- `owner-note`
- `price-sheet`
- `product-sheet`
- `website`

## Knowledge
41 facts, 2 contradiction(s) between sources, 10 gap(s). Examples:
- [Product] Clearline is sold per location; every location gets the booking calendar, and reminders and deposits are added per location.
- [Product] All plans include unlimited staff users, unlimited bookings and the phone app.
- [Product] Clearline Booking is an online booking calendar for one location; customers book from a website, booking link or QR code.
- [Product] Each service has its own length, price and the staff and rooms that can deliver it, so the calendar only offers slots that really work.
- [Product] Booking includes an online booking page in your colours, staff and room calendars, customer records with visit history, a waiting list, booking rules (minimum notice, buffer time, maximum bookings per day) and reports.
- [Product] Staff see their day on the phone app and can block time off; managers with several locations see all in one view and can move bookings between them.
- [Product] Reminders go out by text and email, one the day before and one two hours before, each with a link to confirm, move or cancel.
- [Product] Reminders include 500 text messages per location per month; more come in packs of 500, and email reminders are unlimited.
- **Contradiction:** {"topic": "Monthly plan cancellation notice", "summary": "Notice period for cancelling a monthly plan", "options": [{"statement": "Monthly plans can be cancelled with 30 days' notice.", "language": "en", "evidence": [{"source_id": "92b823cf-ce6c-4a9d-a28e-3958003ff232", "locator": "Contracts", "quote": "Monthly plans can be cancelled with 30 days' notice."}]}, {"statement": "A monthly plan can be 
- **Contradiction:** {"topic": "Front desk training length", "summary": "Training described as one online session of unstated length vs 45 minutes; also website says setup call 30 min vs call says 'one afternoon' - only minor", "options": [{"statement": "Front desk is trained in one online session (length not stated).", "language": "en", "evidence": [{"source_id": "92b823cf-ce6c-4a9d-a28e-3958003ff232", "locator": "Se

## Goal
- Sell Clearline online booking, reminders and deposits to appointment businesses with several chairs, rooms or bays (clinics, salons, workshops, tutoring centres). A win is a signed order form with payment, or a meeting or trial set-up with the Clearline team.
  - *Support:* 1 source(s): website
    - `website` /: "Clearline works best for businesses with two to twenty people taking appointments, in one to ten locations."

## Tone
- Friendly, brief and curious: reps ask about the buyer's day, repeat their pain in numbers, and answer plainly without pressure.
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 01:10: "I hear you. When you say too expensive, is it the monthly amount itself"

## Opening
- Topics: online booking for your business, reminders to cut no-shows, deposits at booking, pricing and the free trial
- Opening question: How do customers book with you today?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 00:28: "And how do patients book today?"

## Questions that fill a field (today all live in the Understand step, or the Order form step)
- **Number of locations** (before_quote; asked in 2 call(s)): How many locations, clinics or workshops do you have?
  - *Support:* 2 source(s): call-1, call-3 (2 call(s))
    - `call-3` 00:27: "How many bays?"
    - `call-1` 00:12: "Tell me a bit about the practice."
- **Number of staff, chairs or bays** (helpful; asked in 2 call(s)): How many chairs, bays or practitioners take appointments?
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 00:17: "How many chairs do you have, and how do people book with you today?"
- **How bookings are handled today** (helpful; asked in 3 call(s)): How do customers book with you today?
  - *Support:* 2 source(s): call-1, call-3 (2 call(s))
    - `call-1` 00:28: "And how do patients book today?"
    - `call-3` 00:20: "Can I ask how bookings work at Kessler Auto today?"
- **Services needing reminders or deposits** (before_quote; asked in 2 call(s)): Do you want reminders only, or also deposits, and for which services?
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 00:56: "Does the free app let you take a deposit?"
- **Who decides** (helpful; asked in 1 call(s)): Who else would be involved in deciding?
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 01:57: "Who else would be involved in deciding?"
- **Legal company name** (before_order_form; asked in 0 call(s)): What is the company's legal name for the order form?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 03:42: "Can you send me the order form?"
- **Invoice email** (before_order_form; asked in 0 call(s)): Which email should invoices go to?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 03:42: "Can you send me the order form?"
- **Signer name and role** (before_order_form; asked in 0 call(s)): Who will sign the order form, and what is their role?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 03:21: "Who decides here is me and the owner"

## Discovery questions
- (helpful; asked in 2 call(s)) What does a no-show cost you?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 01:08: "What does a no-show cost you?"
- (helpful; asked in 2 call(s)) What made you look now?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 00:47: "What made you look now?"
- (helpful; asked in 1 call(s)) What was the hardest part for the team?
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 01:24: "What was the hardest part for the team?"
- (helpful; asked in 1 call(s)) What worries you most about the move?
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 01:58: "What worries you most about the move?"

## Objections ("at any time")
- **Buyer:** It is too expensive for a salon my size, I get a free app now.
  - **Answer:** Find out if it is the monthly amount or doubts about payback. Compare it to a lost colour no-show: if deposits stop one a month, it pays for itself; deposits can be limited to colour and new clients.
  - *What followed:* Buyer agreed to a trial set-up in 1 of 1 call
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 01:54: "If deposits stop one colour no-show a month, it has paid for itself."
- **Buyer:** We tried software before and the team hated it.
  - **Answer:** Clearline only does bookings. Mechanics only see the day's jobs on phone or screen, and customers enter their own details. Offer a short video of what staff see.
  - *What followed:* Buyer asked for the video and agreed to a follow-up call, 1 of 1
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 01:37: "Clearline only does bookings, nothing else."
- **Buyer:** How do we move from the old program without chaos?
  - **Answer:** We import bookings, patients and services from an export in one or two working days, the buyer checks it, and a second export just before switch-over keeps late bookings. Live in about a week.
  - *What followed:* Buyer asked for the order form, 1 of 1
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 02:32: "We take a second export just before the switch, so nothing booked in between is lost."
- **Buyer:** Not now, it is our busy season.
  - **Answer:** Accept the timing, send material for the other decision maker, and book a call for after the season at a time they choose.
  - *What followed:* Follow-up booked in 1 of 1 call
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 02:34: "When would be a good time to talk again, after the season?"
- **Buyer:** I don't have time to set it up.
  - **Answer:** Offer to do the set-up together in 15 minutes before opening; the buyer only names the services.
  - *What followed:* Set-up booked, 1 of 1
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 02:27: "I can set it up with you in fifteen minutes on Monday morning, before you open."

## Limits (prices, discounts, when to offer a meeting or hand over)
- [discount_cap] Discounts are for yearly plans only; up to 10% off the first year without asking the owner. Monthly plans get no discount.
  - *Support:* 1 source(s): owner-note
    - `owner-note` note: "You may give up to 10% off the first year without asking me."
- [other] A rep offered 20% off the setup fee if the order form is signed before month end (above the 10% cap; needs approval).
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 03:45: "I can take 20% off the setup fee for both clinics."
- [other] Quoted in a call: yearly booking plus reminders for two clinics about $170 a month together, setup $250 per clinic.
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 03:30: "about one hundred and seventy dollars a month for both clinics together. Setup is two hundred and fifty per clinic."
- [other] Setup fee waived for a trial salon that continues after the free trial.
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 02:38: "The trial costs nothing, and if you continue, we don't charge setup for the salon."
- [hand_off] When a buyer asks whether Clearline connects to another tool, say the setup team will check and reply within one working day. — when: Buyer asks about an integration with accounting, practice system or website builder.
  - *Support:* 1 source(s): owner-note
    - `owner-note` note: "say we will check and come back within one working day."
- [offer_meeting] Offer a follow-up call or set-up session when the buyer is interested but timing or decision makers need time. — when: Buyer shows a need but cannot decide now or involves a partner.
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 02:41: "Wednesday the twenty-ninth, in the afternoon? With your brother, if he can join."

## Never-do rules
- Never Never promise that Clearline connects to another tool (accounting, a practice system, a website builder) before the setup team has checked it.
  - *Support:* 1 source(s): owner-note
    - `owner-note` note: "Never promise that Clearline connects to another tool"
- Never Never offer a discount on a monthly plan.
  - *Support:* 1 source(s): owner-note
    - `owner-note` note: "Monthly plans get no discount, whatever the size of the business."
- Never Never contact a buyer who asked not to be called during their busy season.
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 02:30: "But don't call me during tyre season."

## Facts for the selling situations (cards)
- [need] Buyers usually come after the phone rings all day, double bookings, or empty chairs from no-shows nobody could fill.
  - *Support:* 1 source(s): website
    - `website` /: "the phone rings all day"
- [fit] Works best for businesses with two to twenty people taking appointments, in one to ten locations. A single practitioner with a few bookings a week usually does fine with a free tool.
  - *Support:* 1 source(s): website
    - `website` /: "A single practitioner with a handful of bookings a week usually does fine with a free tool."
- [value] Reminders usually cut no-shows by about half within two months. Deposits mean a no-show is paid for. A waiting list fills freed slots automatically.
  - *Support:* 1 source(s): product-sheet
    - `product-sheet` Text reminders: "no-shows fall by about half within two months"
- [existing_solution] A free booking app lacks deposits, card at booking and an automatic waiting list. Phone bookings can continue in the same calendar.
  - *Support:* 1 source(s): website
    - `website` /customers: "They moved to Clearline for deposits on colour appointments and for the waiting list."
- [proof] Harbour Physio: no-shows fell from about one in eight to one in twenty in three months. Studio Lumen fills Saturday gaps from the waiting list.
  - *Support:* 1 source(s): website
    - `website` /customers: "no-shows fell from around one in eight appointments to one in twenty"
- [tried_failed] Clearline only does bookings. Staff see their day on the phone app; the front desk usually needs one afternoon, the calendar looks like a paper diary, and we stay for the first two weeks.
  - *Support:* 1 source(s): website
    - `website` /how-it-works: "Front desk teams usually need one afternoon to feel at home."
- [complicated] Live in about a week: a 30-minute call, import in one or two working days, a 45-minute front desk training, then switch on booking. Paper diaries are imported at no extra cost.
  - *Support:* 1 source(s): website
    - `website` /how-it-works: "Up and running in a week"
- [locked_in] Monthly plans can be cancelled with notice (sources say 30 days and 14 days; to be confirmed). Yearly plans are paid twelve months in advance. All data can be exported as a spreadsheet.
  - *Support:* 1 source(s): product-sheet
    - `product-sheet` Contracts: "Monthly plans can be cancelled with 30 days' notice."
- [asks_for_person] Support is by chat and email on working days 8:00 to 18:00, and by phone for urgent calendar problems.
  - *Support:* 1 source(s): product-sheet
    - `product-sheet` Support: "Support by chat and email on working days from 8:00 to 18:00"

## The company's own cards