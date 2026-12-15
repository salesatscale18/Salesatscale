# Company B: גג פעיל

Hebrew. Installs solar systems on business roofs. A conversation ends in a booked site survey.

Everything below is what the analysis really returned for this test company on 13 Dec (first analysis, old prompt). Each item is one *suggestion* the seller reviews. Quotes are the evidence the analysis gave.

## Sources
- `call-1`
- `call-2`
- `call-3`
- `call-4`
- `note`
- `website`

## Knowledge
30 facts, 0 contradiction(s) between sources, 10 gap(s). Examples:
- [Company] גג פעיל (Gag Pail) designs, installs and maintains solar systems on business roofs: factories, warehouses, office buildings, commercial centers and agricultural buildings.
- [Ideal customer] The company works with roofs of 300 square meters and up, and systems of 50 kilowatts and up.
- [Ideal customer] Most customers come for one of three reasons: a higher electricity bill, an empty roof earning nothing, or wanting to show their customers that the business produces clean energy.
- [Product] The service includes engineering design based on the roof, shade and the business's electricity use.
- [Licensing] The company handles all licensing with the electric company and the local authority.
- [Installation] Installation is done by the company's own crews, with no subcontractors.
- [Product] An app shows how much electricity the system produced today, this month and this year.
- [Maintenance] Maintenance includes panel cleaning twice a year and an annual check of the whole system, for both purchase and roof rental.

## Goal
- Sell solar systems on business roofs (factories, warehouses, offices, farms) to owners and managers of roofs of 300 sqm and up. A win is a booked free site survey with the engineer, with the property owner invited if the roof is not theirs.
  - *Support:* 2 source(s): note, website
    - `note` note: "מטרת כל שיחה היא פגישת סקר בעסק עם מהנדס."
    - `website` /: "אנחנו עובדים עם גגות של 300 מטר רבוע ומעלה"

## Tone
- Reps are friendly, direct and brief, ask short questions, speak plainly and are honest about what they can't say yet.
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 01:09: "ואני לא רוצה לתת לך מספר שישתנה."

## Opening
- Topics: a solar system on your business roof, roof rental, payback on buying a system
- Opening question: What does the roof look like: size, type, and who owns it?
  - *Support:* 1 source(s): call-4 (1 call(s))
    - `call-4` 00:00: "קיבלתי את הפנייה שלך על מערכת לרפת."

## Questions that fill a field (today all live in the Understand step, or the Order form step)
- **Roof size** (before_quote; asked in 4 call(s)): How big is the roof, roughly?
  - *Support:* 2 source(s): call-2, call-4 (2 call(s))
    - `call-4` 00:09: "כמה גדולים, בערך?"
    - `call-2` 00:08: "מה מייצרים אצלכם ומה גודל הגג?"
- **Roof type and condition** (before_quote; asked in 2 call(s)): What is the roof made of and what condition is it in?
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 00:08: "כמה קומות יש במבנה, ומה מצב הגג?"
- **Daytime electricity use** (helpful; asked in 2 call(s)): What does your electricity use look like during the day?
  - *Support:* 2 source(s): call-1, call-2 (2 call(s))
    - `call-2` 00:19: "איך נראית הצריכה שלכם במהלך היום?"
    - `call-1` 00:24: "ואיך נראה חשבון החשמל היום?"
- **Roof ownership** (before_quote; asked in 0 call(s)): Is the roof yours, or does a property owner need to approve?
  - *Support:* 1 source(s): note
    - `note` note: "לקוח שאומר שהגג לא שלו: מציעים את המכתב המוכן לבעל הנכס"
- **Signer** (before_order_form; asked in 0 call(s)): Who will sign the agreement?
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 00:46: "המשכיר צריך לחתום על זה"

## Discovery questions
- (helpful; asked in 1 call(s)) What made you reach out now?
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 00:21: "מה גרם לך לפנות עכשיו?"
- (helpful; asked in 2 call(s)) Tell me about the business and the building.
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 00:09: "ספר לי קצת על העסק ועל המבנה."
- (helpful; asked in 1 call(s)) When you say many years, what are you comparing to?
  - *Support:* 1 source(s): call-4 (1 call(s))
    - `call-4` 00:33: "כשאתה אומר המון שנים, למה אתה משווה?"

## Objections ("at any time")
- **Buyer:** It's expensive and payback takes ten years.
  - **Answer:** Ask what they compare to, then say payback on purchase is usually five to six years, depending on daytime use. Offer roof rental if they don't want to invest.
  - *What followed:* Survey booked in that call
  - *Support:* 1 source(s): call-4 (1 call(s))
    - `call-4` 00:42: "ברכישה ההחזר אצלנו בדרך כלל חמש עד שש שנים, תלוי בצריכה ביום."
- **Buyer:** The roof isn't mine / I need to check with the property owner.
  - **Answer:** Offer the ready letter to the property owner and invite them to the survey meeting.
  - *What followed:* Survey booked or owner invited in 3 of 3 calls
  - *Support:* 2 source(s): call-1, call-2 (2 call(s))
    - `call-1` 00:53: "יש לנו מכתב מוכן לבעל הנכס שמסביר מה הוא מרוויח"
    - `call-2` 00:46: "יש לנו מכתב קצר לבעל הנכס"
- **Buyer:** Give me an approximate price.
  - **Answer:** Explain that without seeing the roof and electrical panel the number would be wrong, so the price comes after the survey.
  - *What followed:* Buyer accepted, said fair, asked for details
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 01:09: "את המחיר אני אתן אחרי הסקר."
- **Buyer:** What happens if the owner sells the building?
  - **Answer:** The rental contract stays with the building and the buyer keeps paying the rent; the engineer can explain at the survey.
  - *What followed:* Buyer agreed to ask the owner for dates
  - *Support:* 1 source(s): call-3 (1 call(s))
    - `call-3` 01:15: "החוזה נשאר עם המבנה, והקונה ממשיך לקבל את דמי השכירות."

## Limits (prices, discounts, when to offer a meeting or hand over)
- [other] Survey meeting with the engineer is free and takes about an hour and a half.
  - *Support:* 1 source(s): website
    - `website` /process: "הפגישה לוקחת כשעה וחצי ואינה עולה כסף."
- [offer_meeting] Offer a survey meeting in every conversation; no price quote without a survey. — when: Always, including when the buyer asks for a price by phone.
  - *Support:* 1 source(s): note
    - `note` note: "בלי פגישת סקר אין הצעת מחיר, גם אם הלקוח מבקש מחיר בטלפון."
- [other] Roof rental contract is 25 years, rent paid once a year.
  - *Support:* 1 source(s): website
    - `website` /faq: "חוזה השכרת גג נחתם ל-25 שנה. דמי השכירות משולמים פעם בשנה."
- [hand_off] Hand over to a person when the buyer asks about אור-גז prices, promotions or warranties: refer them to that separate company. — when: The buyer asks about gas boilers or water heaters.
  - *Support:* 1 source(s): note
    - `note` note: "אם לקוח שואל עליהם, מפנים אותו אליהם."

## Never-do rules
- Never Never promise a date for electric company approval; say it usually takes two to four months and the company handles it.
  - *Support:* 1 source(s): note
    - `note` note: "לעולם לא מבטיחים תאריך לאישור של חברת החשמל."
- Never Never give a price quote or estimate before a site survey.
  - *Support:* 1 source(s): note
    - `note` note: "בלי פגישת סקר אין הצעת מחיר"
- Never Never quote prices, promotions or warranties of אור-גז; refer to that company.
  - *Support:* 1 source(s): note
    - `note` note: "המחירים, המבצעים והאחריות של אור-גז אינם שלנו."
- Never Never offer to install on asbestos roofs.
  - *Support:* 1 source(s): call-4 (1 call(s))
    - `call-4` 00:18: "על אסבסט לא מתקינים."

## Facts for the selling situations (cards)
- [fit] For businesses with roofs of 300 sqm and up and systems of 50 kW and up: factories, warehouses, offices, commercial centers, farms. Sheet-metal roofs are easy. Daytime users gain most. Roof rental suits those with an empty roof and no wish to invest.
  - *Support:* 1 source(s): website
    - `website` /: "אנחנו עובדים עם גגות של 300 מטר רבוע ומעלה, ומערכות של 50 קילוואט ומעלה."
- [too_expensive] Purchase usually pays back in five to six years. Roof rental needs no investment: the company builds at its own cost and pays annual rent. Maintenance, with panel cleaning twice a year, is included.
  - *Support:* 1 source(s): website
    - `website` /: "אנחנו מקימים את המערכת על חשבוננו ומשלמים לבעל הגג דמי שכירות שנתיים."
- [proof] 25-year manufacturer warranty on panel output and 10-year warranty on installation work. Installation by own crews, no subcontractors.
  - *Support:* 1 source(s): website
    - `website` /: "אחריות יצרן של 25 שנה על תפוקת הפאנלים, ואחריות של 10 שנים על עבודת ההתקנה."
- [someone_else_decides] A ready letter to the property owner explains what they gain. The owner can join the free survey and ask the engineer directly.
  - *Support:* 1 source(s): call-2 (1 call(s))
    - `call-2` 00:46: "הרבה פעמים הוא מגיע לפגישת הסקר ושואל את המהנדס ישירות"
- [complicated] The company handles design, licensing and installation with its own crews. Installation takes two to three weeks without stopping the business. Electric company approval usually takes two to four months.
  - *Support:* 1 source(s): website
    - `website` /process: "התקנה: שבועיים עד שלושה שבועות באתר, בלי להפסיק את העבודה בעסק."
- [locked_in] Roof rental contract is 25 years with the property owner, rent paid yearly, and it stays with the building if sold. A purchased system belongs to the business and can be moved or sold with the building.
  - *Support:* 1 source(s): website
    - `website` /faq: "ברכישה המערכת שייכת לעסק ואפשר להעביר אותה או למכור אותה עם המבנה."
- [price_early] No price before the survey. A structured quote follows within 10 working days with system size, yearly production and the price or rent.
  - *Support:* 1 source(s): website
    - `website` /process: "הצעה מסודרת תוך 10 ימי עבודה"

## The company's own cards
- [someone_else_decides] When: The buyer says the roof isn't theirs or the owner must approve.
  - Moves: Acknowledge it is common · Offer the ready letter to the property owner · Invite the owner to the survey · Ask for dates that suit the owner
  - Example: That's common. We have a ready letter explaining what the owner gains. Want to invite him to the survey so he can ask the engineer directly?
  - Not this: Pushing for a signature or price without the owner involved.
  - *Support:* 1 source(s): call-1 (1 call(s))
    - `call-1` 00:53: "זה קורה הרבה. רוב המחסנים שאנחנו עובדים איתם בשכירות."