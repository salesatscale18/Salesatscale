/**
 * Scripted model replies (record_facts, record_playbook) for the fixture companies, for ScriptedPipelineLlm: a
 * plausible answer a good model would give, derived from the answer keys, with REAL section locators and quotes (every
 * quote is looked up in the seeded sections: a quote that is not there throws). Each reply also carries what the
 * code's guards must catch (a discount heard only in a call as a fact, one customer's story, a quote from nowhere),
 * so a chain test sees the guards work. No model is called.
 */
import { normalizeQuote } from "@/lib/pipeline/validate";
import type { SeededCompany } from "./seed";

type Ev = { source_id: string; locator: string; quote: string };

/** Evidence for a quote of the source `key`: the section that holds it (whole words, case and punctuation ignored). */
export function evidenceFinder(seeded: Pick<SeededCompany, "ids" | "sections">) {
  return (key: string, quote: string): Ev => {
    const id = seeded.ids[key];
    if (!id) throw new Error(`scripted evidence: no source ${key}`);
    const q = normalizeQuote(quote);
    const sec = seeded.sections.find((x) => x.sourceId === id && ` ${normalizeQuote(x.text)} `.includes(` ${q} `));
    if (!sec) throw new Error(`scripted evidence: "${quote}" is not in ${key}`);
    return { source_id: id, locator: sec.locator, quote };
  };
}

const fact = (topic: string, statement: string, evidence: Ev[], extra: Record<string, unknown> = {}) =>
  ({ topic, statement, language: "en", customer_specific: false, known_fact_id: "", evidence, ...extra });

// ---------------------------------------------------------------------------
// Company A
// ---------------------------------------------------------------------------

export function factsReplyA(seeded: Pick<SeededCompany, "ids" | "sections">) {
  const ev = evidenceFinder(seeded);
  return {
    facts: [
      fact("Product", "Customers book free slots online themselves, from the seller's website, a booking link or a QR code.", [ev("website", "Your customers book a free slot themselves, day or night")]),
      fact("Product", "Staff see one calendar for all locations, per person and per room, on the desk computer and on their phones.", [ev("website", "Your team sees one calendar per location, per person and per room")]),
      fact("Product", "Reminders go by text and email the day before and two hours before, with a link to confirm or move the booking.", [ev("website", "Text and email reminders the day before and two hours before")]),
      fact("Product", "Text reminders include 500 text messages per location per month; email reminders are unlimited.", [ev("product-sheet", "Includes 500 text messages per location per month"), ev("product-sheet", "Email reminders are unlimited")]),
      fact("Product", "Deposits or card details can be taken at booking for chosen services, and a no-show or late cancellation is charged automatically.", [ev("product-sheet", "A no-show or a late cancellation is charged automatically under your policy")]),
      fact("Product", "A waiting list offers a freed slot to the next customer automatically.", [ev("website", "A waiting list that offers a freed slot to the next customer automatically")]),
      fact("Ideal customer", "Clearline works best for businesses with two to twenty people taking appointments, in one to ten locations.", [ev("website", "Clearline works best for businesses with two to twenty people taking appointments, in one to ten locations")]),
      fact("Setup", "A new account is up and running in about a week: a setup call, the import, one training session, then online booking is switched on.", [ev("website", "Up and running in a week")]),
      fact("Setup", "Imports from common booking tools and spreadsheets take one or two working days.", [ev("product-sheet", "Imports from common booking tools and spreadsheets take one or two working days")]),
      fact("Setup", "Bookings can be imported from a printed or photographed diary for the next eight weeks, at no extra cost.", [ev("website", "we import from a printed or photographed diary for the next eight weeks of bookings, at no extra cost")]),
      fact("Setup", "The front desk is trained in one 45-minute online session.", [ev("website", "We train your front desk in one 45-minute online session")]),
      fact("Plans", "All plans include unlimited staff users, unlimited bookings and the phone app.", [ev("product-sheet", "All plans include unlimited staff users, unlimited bookings and the phone app")]),
      fact("Plans", "Clearline is sold per location.", [ev("product-sheet", "Clearline is sold per location")]),
      fact("Support", "Support is by chat and email on working days from 8:00 to 18:00, and by phone for urgent problems with the calendar.", [ev("product-sheet", "Support by chat and email on working days from 8:00 to 18:00")]),
      fact("Security", "Data is stored in the EU, backed up daily and encrypted in transit and at rest.", [ev("product-sheet", "Your data is stored in the EU, backed up daily and encrypted in transit and at rest")]),
      fact("Security", "All bookings and customers can be exported as a spreadsheet at any time.", [ev("product-sheet", "You can export all your bookings and customers at any time as a spreadsheet")]),
      fact("Value", "Businesses that switch on reminders usually see no-shows fall by about half within two months.", [ev("product-sheet", "Businesses that switch on reminders usually see no-shows fall by about half within two months")]),
      fact("Product", "Customers do not need an app: they book in the browser from the booking page.", [ev("website", "Customers book in the browser from your booking page")]),
      fact("Product", "Deposits are taken online through the payment partner, not through the card terminal.", [ev("website", "Deposits are taken online through our payment partner, not through your card terminal")]),
      // One customer's figures: kept back by the model (customer_specific).
      fact("Value", "About one in nine appointments was a no-show at the physiotherapy practice.", [ev("call-1", "about one in nine appointments was a no-show")], { customer_specific: true }),
      // A discount heard only in a call: the pricing guard drops it.
      fact("Pricing terms", "Signing the order form this month gives 20% off the setup fee.", [ev("call-1", "I can take 20% off the setup fee")]),
      // A quote found nowhere: dropped (no valid evidence).
      fact("Support", "Phone support answers within one hour.", [{ source_id: seeded.ids["product-sheet"], locator: "Support", quote: "phone support answers within one hour" }]),
    ],
    contradictions: [{
      topic: "Contract", summary: "Notice period for cancelling a monthly plan",
      options: [
        { statement: "Monthly plans can be cancelled with 30 days' notice.", language: "en", evidence: [ev("product-sheet", "Monthly plans can be cancelled with 30 days' notice")] },
        { statement: "A monthly plan can be cancelled at any time with 14 days' notice.", language: "en", evidence: [ev("website", "A monthly plan can be cancelled at any time with 14 days' notice")] },
      ],
    }],
    gaps: [
      { topic: "Integrations", question: "Does Clearline connect to accounting or practice software?" },
      { topic: "Support", question: "What is the first-response time for chat and email?" },
    ],
    source_about: [
      { source_id: seeded.ids.website, about: "Product, setup, customers, FAQ" },
      { source_id: seeded.ids["product-sheet"], about: "Products, plans, contract, data" },
      { source_id: seeded.ids["owner-note"], about: "Owner's sales rules" },
      { source_id: seeded.ids["call-1"], about: "Clinic call, migration concern, order form" },
      { source_id: seeded.ids["call-2"], about: "Salon trial call, price objection" },
      { source_id: seeded.ids["call-3"], about: "Workshop call, bad past software" },
    ],
    customer_specific: [
      { source_id: seeded.ids["call-1"], locator: ev("call-1", "We counted last month").locator, note: "The practice's own no-show count is about this customer." },
      { source_id: seeded.ids["call-2"], locator: ev("call-2", "So three hundred gone").locator, note: "The salon's lost colour appointments are about this customer." },
    ],
  };
}

export function playbookReplyA(seeded: Pick<SeededCompany, "ids" | "sections">) {
  const ev = evidenceFinder(seeded);
  return {
    goal: { text: "Help appointment businesses with two or more people taking bookings move to online booking, reminders and deposits, and send them the order form.", text_he: "", evidence: [ev("website", "Clearline works best for businesses with two to twenty people taking appointments")] },
    fields: [
      { key: "locations", label: "Number of locations", label_he: "", stage: "before_quote", example_question: "How many locations take bookings?", example_question_he: "", asked_in_calls: 3, evidence: [ev("product-sheet", "Clearline is sold per location")] },
      { key: "plan", label: "Monthly or yearly plan", label_he: "", stage: "before_quote", example_question: "Would you rather pay monthly or yearly?", example_question_he: "", asked_in_calls: 1, evidence: [ev("call-1", "Two clinics, booking and reminders, on a yearly plan")] },
      { key: "booking_today", label: "How bookings are made today", label_he: "", stage: "helpful", example_question: "How do customers book with you today?", example_question_he: "", asked_in_calls: 3, evidence: [ev("call-1", "And how do patients book today?")] },
      { key: "company_name", label: "Company legal name", label_he: "", stage: "before_order_form", example_question: "", example_question_he: "", asked_in_calls: 0, evidence: [ev("call-1", "Can you send me the order form?")] },
    ],
    objections: [
      { objection: "How do we move over without losing our existing bookings?", objection_he: "", answer: "We import bookings, customers and services for you in one or two working days and take a second export just before the switch; you keep working in your current tool until then.", answer_he: "", outcome: "order form requested in 1 of 1 calls", evidence: [ev("call-1", "If we lose them or have to type them in by hand"), ev("call-1", "We take a second export just before the switch")] },
      { objection: "It's too expensive for a business our size.", objection_he: "", answer: "Ask whether it is the monthly amount or not being sure it comes back, then set it against what missed appointments cost them.", answer_he: "", outcome: "trial setup booked in 1 of 1 calls", evidence: [ev("call-2", "It is too expensive for a salon my size"), ev("call-2", "is it the monthly amount itself, or that you are not sure you would get it back")] },
      { objection: "We tried software before and the team hated it.", objection_he: "", answer: "Clearline only does bookings: staff see only the day's jobs on a phone or a screen, and the customer types in their own details.", answer_he: "", outcome: "follow-up booked in 1 of 1 calls", evidence: [ev("call-3", "we tried software before"), ev("call-3", "Clearline only does bookings, nothing else")] },
      { objection: "Not another year contract.", objection_he: "", answer: "The monthly plan can be cancelled with 30 days' notice.", answer_he: "", outcome: "", evidence: [ev("call-3", "Not another year contract"), ev("call-3", "The monthly plan can be cancelled with thirty days' notice")] },
      // Built on call-1's customer story (the locator stage 1 kept back): the customer guard drops it.
      { objection: "One in nine of our appointments are no-shows.", objection_he: "", answer: "Reminders and deposits for first visits cut no-shows.", answer_he: "", outcome: "", evidence: [ev("call-1", "We counted last month")] },
    ],
    limits: [
      { rule: "Up to 10% off the first year of a yearly plan without asking", rule_he: "", setting: "discount_cap", max_discount_percent: 10, sku: "", quantity: 0, condition: "", evidence: [ev("owner-note", "You may give up to 10% off the first year without asking me")] },
      { rule: "20% off the setup fee when the order form is signed this month", rule_he: "", setting: "other", max_discount_percent: 0, sku: "", quantity: 0, condition: "", evidence: [ev("call-1", "I can take 20% off the setup fee")] },
    ],
    tone: { text: "Plain and practical; asks about the buyer's day before talking about the product.", text_he: "", evidence: [ev("call-1", "Tell me a bit about the practice")] },
    never: [
      { rule: "promise that Clearline connects to another tool before the setup team has checked it", rule_he: "", evidence: [ev("owner-note", "Never promise that Clearline connects to another tool")] },
      { rule: "give a discount on a monthly plan", rule_he: "", evidence: [ev("owner-note", "Monthly plans get no discount")] },
    ],
    discovery_questions: [
      { label: "What made them look now", question: "What made you look at this now?", question_he: "", role: "helpful", asked_in_calls: 2, evidence: [ev("call-1", "What made you look now?")] },
      { label: "Cost of a no-show", question: "What does a no-show cost you?", question_he: "", role: "helpful", asked_in_calls: 2, evidence: [ev("call-1", "What does a no-show cost you?")] },
    ],
    opener: {
      leads_ask_about: "online booking for your business",
      topics: [{ text: "online booking for your business", text_he: "" }, { text: "reminders to cut no-shows", text_he: "" }, { text: "deposits at booking", text_he: "" }],
      opening_question: "How do customers book with you today?",
      opening_question_he: "",
      evidence: [ev("website", "Online booking that shows only the slots that are really free")],
    },
    play_content: [
      { play: "value", content: "Businesses that switch on reminders usually see no-shows fall by about half within two months.", evidence: [ev("product-sheet", "usually see no-shows fall by about half within two months")] },
      { play: "tried_failed", content: "Clearline only does bookings; staff see only the day's jobs, and customers type in their own details.", evidence: [ev("call-3", "Clearline only does bookings, nothing else")] },
      // Only a buyer's words in a call: the customer guard drops it (buyer_words).
      { play: "not_now", content: "Tyre season starts in three weeks and nothing changes during it.", evidence: [ev("call-3", "Tyre season starts in three weeks")] },
    ],
    play_cards: [{
      play: "tried_failed",
      when: "The buyer says they tried software before and the team gave up on it.",
      moves: ["Ask what the hardest part was for the team.", "Say Clearline only does bookings and staff only see their day.", "Offer a short video of what staff see, to show the others."],
      example: "That sounds painful. What was the hardest part for the team?",
      not_this: "Our software is much better than what you had.",
      evidence: [ev("call-3", "What was the hardest part for the team?")],
    }],
    catalog_items: [],
  };
}

// ---------------------------------------------------------------------------
// Company B (Hebrew sources; facts and playbook in English, with the *_he versions rule 5 asks for)
// ---------------------------------------------------------------------------

export function factsReplyB(seeded: Pick<SeededCompany, "ids" | "sections">) {
  const ev = evidenceFinder(seeded);
  return {
    facts: [
      fact("Company", "The company designs, installs and maintains rooftop solar systems for businesses.", [ev("website", "גג פעיל מתכננת, מקימה ומתחזקת מערכות סולאריות על גגות של עסקים")]),
      fact("Ideal customer", "It works with roofs of 300 square metres and up, and systems of 50 kW and up.", [ev("website", "אנחנו עובדים עם גגות של 300 מטר רבוע ומעלה")]),
      fact("Process", "The company handles all licensing with the electric company and the local authority.", [ev("website", "טיפול מלא ברישוי מול חברת החשמל ומול הרשות המקומית")]),
      fact("Installation", "Installation is done by the company's own crews, without subcontractors.", [ev("website", "התקנה על ידי צוותים של החברה, בלי קבלני משנה")]),
      fact("Product", "An app shows how much electricity the system produced today, this month and this year.", [ev("website", "אפליקציה שמראה כמה חשמל המערכת ייצרה היום, החודש והשנה")]),
      fact("Maintenance", "Maintenance includes cleaning the panels twice a year and a yearly check of the whole system.", [ev("website", "ניקוי פאנלים פעמיים בשנה ובדיקה שנתית של כל המערכת")]),
      fact("Value", "On a purchase, the investment usually pays back within five to six years.", [ev("website", "ההשקעה מוחזרת בדרך כלל תוך חמש עד שש שנים")]),
      fact("Roof lease", "With a roof lease the company builds the system at its own cost and pays the roof owner a yearly rent; the business invests nothing.", [ev("website", "אנחנו מקימים את המערכת על חשבוננו ומשלמים לבעל הגג דמי שכירות שנתיים")]),
      fact("Warranty", "Panels have a 25-year manufacturer warranty on output, and the installation work has a 10-year warranty.", [ev("website", "אחריות יצרן של 25 שנה על תפוקת הפאנלים")]),
      fact("Process", "The site survey with an engineer and a salesperson takes about an hour and a half and costs nothing.", [ev("website", "הפגישה לוקחת כשעה וחצי ואינה עולה כסף")]),
      fact("Process", "A detailed proposal comes within 10 working days of the survey.", [ev("website", "הצעה מסודרת תוך 10 ימי עבודה")]),
      fact("Process", "The electric company's approval usually takes two to four months.", [ev("website", "אישור חברת החשמל לוקח בדרך כלל בין חודשיים לארבעה חודשים")]),
      fact("Installation", "Installation takes two to three weeks on site, without stopping work at the business.", [ev("website", "שבועיים עד שלושה שבועות באתר, בלי להפסיק את העבודה בעסק")]),
      fact("Roof lease", "A roof lease contract is signed for 25 years, and the rent is paid once a year.", [ev("website", "חוזה השכרת גג נחתם ל-25 שנה")]),
      fact("Roof lease", "The roof lease contract is with the property owner and stays with the building.", [ev("website", "בהשכרת גג החוזה הוא עם בעל הנכס ונשאר עם המבנה")]),
      fact("Installation", "Systems are not installed on asbestos roofs; the survey checks which part needs replacing.", [ev("call-4", "על אסבסט לא מתקינים")]),
      // The second brand of the note: the model keeps it out (it is another company's offer).
      // A buyer's own figure, kept back.
      fact("Value", "The plastics factory pays about 40,000 shekels a month for electricity.", [ev("call-2", "אני משלם בערך 40 אלף שקל בחודש על חשמל")], { customer_specific: true }),
    ],
    contradictions: [],
    gaps: [{ topic: "Pricing", question: "What does a typical 100 kW system cost on a purchase?" }],
    source_about: [
      { source_id: seeded.ids.website, about: "Company, process, roof lease FAQ" },
      { source_id: seeded.ids.note, about: "Owner's sales rules" },
      { source_id: seeded.ids["call-1"], about: "Warehouse call, rented roof" },
      { source_id: seeded.ids["call-2"], about: "Factory call, landlord, price ask" },
      { source_id: seeded.ids["call-3"], about: "Office building call, lease terms" },
      { source_id: seeded.ids["call-4"], about: "Farm call, payback objection" },
    ],
    customer_specific: [
      { source_id: seeded.ids["call-1"], locator: ev("call-1", "בשנה האחרונה הוא עלה בערך בעשרים אחוז").locator, note: "The warehouse's own bill rise is about this customer." },
    ],
  };
}

export function playbookReplyB(seeded: Pick<SeededCompany, "ids" | "sections">) {
  const ev = evidenceFinder(seeded);
  return {
    goal: { text: "Help businesses with a large roof see whether solar fits them, bought or on a roof lease, and book a free site survey with an engineer.", text_he: "לעזור לעסקים עם גג גדול לבדוק אם מערכת סולארית מתאימה להם, ברכישה או בהשכרת גג, ולקבוע פגישת סקר חינם עם מהנדס.", evidence: [ev("note", "מטרת כל שיחה היא פגישת סקר בעסק עם מהנדס")] },
    fields: [
      { key: "roof_size", label: "Roof size", label_he: "גודל הגג", stage: "before_quote", example_question: "How big is the roof, roughly?", example_question_he: "מה גודל הגג, בערך?", asked_in_calls: 4, evidence: [ev("call-4", "כמה גדולים, בערך?")] },
      { key: "owned_or_rented", label: "Owned or rented building", label_he: "מבנה בבעלות או בשכירות", stage: "before_quote", example_question: "Is the building yours, or do you rent it?", example_question_he: "המבנה שלכם או בשכירות?", asked_in_calls: 3, evidence: [ev("call-1", "הגג לא שלנו, אנחנו שוכרים את המבנה")] },
    ],
    objections: [
      { objection: "The roof is not ours; we rent the building.", objection_he: "הגג לא שלנו, אנחנו שוכרים את המבנה.", answer: "Offer the ready letter for the property owner and invite the owner to the site survey.", answer_he: "מציעים את המכתב המוכן לבעל הנכס ומזמינים אותו לפגישת הסקר.", outcome: "survey booked in 1 of 3 calls", evidence: [ev("call-1", "הגג לא שלנו, אנחנו שוכרים את המבנה"), ev("call-2", "אני צריך לבדוק עם בעל הנכס"), ev("call-3", "המשכיר צריך לחתום על זה")] },
      { objection: "The payback takes too many years.", objection_he: "ההחזר לוקח יותר מדי שנים.", answer: "On a purchase the payback is usually five to six years; with a roof lease there is no investment at all.", answer_he: "ברכישה ההחזר בדרך כלל חמש עד שש שנים; בהשכרת גג אין השקעה בכלל.", outcome: "survey booked in 1 of 1 calls", evidence: [ev("call-4", "וגם שההחזר לוקח המון שנים"), ev("call-4", "ברכישה ההחזר אצלנו בדרך כלל חמש עד שש שנים")] },
    ],
    limits: [
      { rule: "Offer the site survey before any price", rule_he: "מציעים פגישת סקר לפני כל מחיר", setting: "offer_meeting", max_discount_percent: 0, sku: "", quantity: 0, condition: "The buyer asks for a price before the site survey.", evidence: [ev("note", "בלי פגישת סקר אין הצעת מחיר")] },
    ],
    tone: { text: "Warm and direct; asks about the building before the system.", text_he: "חם וישיר; שואל על המבנה לפני המערכת.", evidence: [ev("call-1", "ספר לי קצת על העסק ועל המבנה")] },
    never: [
      { rule: "promise a date for the electric company's approval", rule_he: "להבטיח תאריך לאישור חברת החשמל", evidence: [ev("note", "לעולם לא מבטיחים תאריך לאישור של חברת החשמל")] },
    ],
    discovery_questions: [],
    opener: {
      leads_ask_about: "a solar system on your business roof",
      topics: [{ text: "a solar system on your business roof", text_he: "מערכת סולארית על הגג של העסק" }, { text: "a roof lease with no investment", text_he: "השכרת גג בלי השקעה" }],
      opening_question: "What does the business do, and is the building yours?",
      opening_question_he: "מה העסק עושה, והמבנה בבעלותכם?",
      evidence: [ev("website", "גג פעיל מתכננת, מקימה ומתחזקת מערכות סולאריות")],
    },
    play_content: [
      { play: "someone_else_decides", content: "With a roof lease the contract is with the property owner and stays with the building.", evidence: [ev("website", "בהשכרת גג החוזה הוא עם בעל הנכס ונשאר עם המבנה")] },
      // The REP's words in a Hebrew call (speaker "נציג"): a general argument of the seller, but see the chain test.
      { play: "too_expensive", content: "On a purchase the payback is usually five to six years; with a roof lease the business invests nothing.", evidence: [ev("call-4", "ברכישה ההחזר אצלנו בדרך כלל חמש עד שש שנים")] },
    ],
    play_cards: [],
    catalog_items: [],
  };
}
