/**
 * Setup · Playbook › Conversation flow › Map (setup map M1, UX brief and rulings of 15 Dec 2026): the whole map screen
 * as data. Pure and total; unit-tested; no write path. Nothing here is read by the agent.
 *
 * - The playbook side comes through the existing resolvers only: the steps, their numbers, names, goals and "Ends when"
 *   sentences through lib/agent/flow-view.ts (flowView, flowStepEditor, stepBoard, doneWhenText), a step's cards and
 *   price text through lib/agent/step-content.ts (stepContent). No second copy of their rules.
 * - The sources side is `AnalysisPieces | null` (lib/agent/setup-map-types.ts). With null: every row is Yours or
 *   Standard, no evidence, no "Seen in" line, no pill, no "To review" (UX ruling 14).
 *
 * Status rule (UX rulings, "The status rule"): New = an undecided suggestion; Standard = equals the platform default
 * (a seeded starting question, the platform goal, a setting on its default, a platform rule; read-only platform rules
 * show as Standard with a lock); Yours = everything else. Objections, limits and never-do rules have no platform
 * default: only New or Yours.
 *
 * Two tabs: "The conversation" (one card per flow step in order, steps seen in the calls that the flow does not have
 * at their usual place, "How it ends" last; every step has the same four sections: Goal · Questions · What the agent
 * says · Ends when) and "At any time" (four cards: Objections · Prices and offers · Rules · How the agent writes;
 * Buyer questions is a link line to Knowledge, not a card).
 *
 * Strings come from `t` (lib/i18n), as flow-view.ts does.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import { messages, t, type MessageKey } from "@/lib/i18n";
import { resolveFlow, type FlowOutcome, type StepKind } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS, type SalesStageId } from "@/lib/sales-core/stages";
import { salesSettingDef, settingTextOf, OWN_TEXT_VALUE, type SalesSettingDef } from "@/lib/sales-core/settings";
import { DEFAULT_PLAYS } from "./core/plays";
import { readOpener } from "./core/opener";
import { DEFAULT_CALL_ROLE } from "./core/call-role";
import { QUESTION_BUDGET } from "./core/stage";
import { defaultPlaybook } from "./playbook";
import { activeOffers, defaultOffers, hasStoredOffers, offersOf, type StoredOffer } from "./offer-settings";
import { AGENT_SETTINGS, PRICES_QUOTE_SETTINGS, salesSettingsWithTextsOf } from "./sales-settings";
import { doneWhenText, flowStepEditor, flowView, type FlowViewSource } from "./flow-view";
import { defaultFieldStep, questionSteps, stepContent } from "./step-content";
import type {
  Alone, AnalysisPieces, PieceBase, PieceStatus, QuestionPiece, QuestionPurpose, StepPiece, Support,
} from "./setup-map-types";

/** What the map reads of a playbook: the flow screen's source and the "At any time" parts. */
export type SetupMapSource = FlowViewSource & Partial<Pick<Playbook, "neverDo" | "offerMeetingWhen" | "handOffWhen" | "exceptions" | "tone" | "callRole" | "opener" | "goal">> & {
  quotePresentation?: unknown; settingTexts?: unknown;
};

export type MapTab = "conversation" | "any";
export type AnyCardId = "objections" | "prices" | "rules" | "writes";

/** What a row would offer (M3/M4 build them; the read-only map shows none). */
export type MapAction = "accept" | "remove" | "edit" | "menu" | "open_page";

/** Where an "open its page" row leads (the page turns it into a URL). */
export type MapLink = { to: "plays"; play: PlayKey } | { to: "opening" | "offers" | "limits" | "close" | "never" | "agent" | "objections" | "after" | "order_form" | "knowledge" | "draft" };

/** One row, the same shape in both tabs and for every kind of item. */
export type MapRow = {
  id: string;
  /** The text (a question's name, an objection's buyer words, a rule). */
  text: string;
  /** The muted second line ("Answer: …", how the agent asks a question, a setting's chosen option). */
  second?: string;
  status: PieceStatus;
  /** A platform item nobody can change here (shown with the lock and "Set by the platform"). */
  locked?: true;
  /** A question's property tag. */
  tag?: QuestionPurpose;
  /** Grey information that is not a setting ("Seen in Present"). */
  info?: string;
  /** The evidence count and unit ("2 calls", "1 document"); null: nothing from the sources. */
  evidence: { n: number; unit: "calls" | "documents" } | null;
  actions: MapAction[];
  /** New rows: why it is approved one by one (absent: it may go in bulk). */
  alone?: Alone;
  /** New rows: counted by "Accept all seen in 2 calls or more". */
  bulk?: true;
  link?: MapLink;
};

export type MapSection = {
  id: "goal" | "questions" | "says" | "ends" | "endings" | "objections" | "offers" | "prices" | "limits" | "never" | "tone" | "settings";
  title: string;
  rows: MapRow[];
  /** New rows in this section. */
  toReview: number;
  /** In "All", what an empty section says. */
  empty: string;
  /** A quiet line under the section (the ending's "Only 'Order on the call' can be run today."). */
  note?: string;
};

export type MapPill = { kind: "review" | "none" | "not_available" | "no_clear_ending"; text: string };

export type MapCard = {
  /** A step id, `seen.<n>` (a step seen in the calls that the flow does not have), `ending`, or an "At any time" card. */
  id: string;
  tab: MapTab;
  /** Its place among the steps that are on (null: off, not a step, or a card of "At any time"). */
  number: number | null;
  name: string;
  /** The platform kind, when it says more than the name (null: the name is the kind's own). */
  kind: string | null;
  /** A step of the flow that is off. */
  off: boolean;
  /** "Seen in 3 of 4 calls" (null: not known). */
  seen: string | null;
  /** ONE pill (null: no analysis). */
  pill: MapPill | null;
  /** A step the agent cannot run yet: dashed border. */
  dashed: boolean;
  toReview: number;
  total: number;
  /** New rows that "Accept all N" would take. */
  bulk: number;
  sections: MapSection[];
};

export type SetupMapView = {
  /** Something came from the sources (an analysis finished). */
  analysis: boolean;
  /** The one-line summary above the map. */
  summary: string;
  /** The statuses the key explains, in order. */
  key: { status: PieceStatus; text: string }[];
  tabs: { id: MapTab; label: string; /** null: no analysis (no counts on the tabs). */ count: number | null; cards: MapCard[] }[];
  toReview: number;
  /** "Accept all seen in 2 calls or more (N)": N (built in M4). */
  bulk: number;
  /** Suggestions the map has no place for yet (the list page). */
  elsewhere: number;
  /** "Facts the agent may say: Knowledge (N)". */
  knowledgeLine: string;
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

const evidenceOf = (s: Support): MapRow["evidence"] => (s ? { n: s.n, unit: s.unit } : null);

/** The actions of a row by its status: New rows get Accept · Remove · Edit, others Edit (and the ⋮ menu where the list has one). */
function actionsOf(status: PieceStatus, opts: { menu?: boolean; locked?: boolean; page?: boolean } = {}): MapAction[] {
  if (status === "new") return ["accept", "remove", "edit"];
  if (opts.locked) return [];
  if (opts.page) return ["open_page"];
  return opts.menu ? ["edit", "menu"] : ["edit"];
}

/** A row for a New piece. */
function newRow(piece: PieceBase, row: Omit<MapRow, "id" | "status" | "evidence" | "actions">): MapRow {
  return {
    id: `new.${piece.id}`, status: "new", evidence: evidenceOf(piece.support), actions: actionsOf("new"), ...row,
    ...(piece.alone ? { alone: piece.alone } : {}), ...(piece.seenTwice && !piece.alone ? { bulk: true as const } : {}),
  };
}

function section(id: MapSection["id"], title: MessageKey, rows: MapRow[], empty: MessageKey = "map.section.empty", note?: string): MapSection {
  return { id, title: t(title), rows, toReview: rows.filter((r) => r.status === "new").length, empty: t(empty), ...(note ? { note } : {}) };
}

const PURPOSE_OF_NEED: Record<"quote" | "pitch" | "extra" | "form", QuestionPurpose> = { quote: "quote", pitch: "pitch", extra: "understand", form: "form" };

/** A kind's platform name: the screen's step name for today's six, the map's own words for later kinds. */
function kindName(kind: StepKind): string {
  return (SALES_STAGE_IDS as readonly string[]).includes(kind) ? t(`flow.step.${kind}.name` as MessageKey) : t(`map.kind.${kind}` as MessageKey);
}

/** A setting's words on the screen (settings-section.tsx's own rule): its i18n key when there is one, else the definition's English. */
function settingWords(key: string, part: string, fallback: string): string {
  const k = `playbook.settings.${key}.${part}`;
  return k in messages.en ? t(k as MessageKey) : fallback;
}

/** The pieces matched to an item of the playbook that are not New (yours / standard): their support goes on that row. */
function matched<T extends PieceBase>(list: readonly T[], test: (x: T) => boolean): Support {
  const hit = list.find((x) => x.status !== "new" && test(x));
  return hit ? hit.support : null;
}

function cardPill(analysis: boolean, card: { toReview: number; dashed: boolean; unclear?: boolean }): MapPill | null {
  if (!analysis) return null;
  if (card.dashed) return { kind: "not_available", text: t("map.pill.not_available") };
  if (card.unclear) return { kind: "no_clear_ending", text: t("map.pill.no_clear_ending") };
  if (card.toReview > 0) return { kind: "review", text: t("map.pill.review", { n: card.toReview }) };
  return { kind: "none", text: t("map.pill.none") };
}

function card(base: Omit<MapCard, "toReview" | "total" | "bulk" | "pill">, analysis: boolean, unclear = false): MapCard {
  const rows = base.sections.flatMap((s) => s.rows);
  const toReview = rows.filter((r) => r.status === "new").length;
  return {
    ...base, toReview, total: rows.length, bulk: rows.filter((r) => r.bulk).length,
    pill: cardPill(analysis, { toReview, dashed: base.dashed, unclear }),
  };
}

const seenText = (share: { n: number; of: number } | null | undefined) => (share ? t("map.seen", { n: share.n, of: share.of }) : null);

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------

/** The starting playbook's questions (lib/agent/playbook.ts defaultPlaybook): a question equal to one of them is Standard. */
const SEEDED = defaultPlaybook("", 0).fields;
const isSeeded = (f: { key: string; label: string; stage: string }) => SEEDED.some((s) => s.key === f.key && s.label === f.label.trim() && s.stage === f.stage);

/** The New question rows of a step, from every step piece (a question's own `step` wins, else its piece's step, else the default home). */
function newQuestionsByStep(pieces: AnalysisPieces | null, homeOf: (q: QuestionPiece, sp: StepPiece) => string | null): Map<string, QuestionPiece[]> {
  const out = new Map<string, QuestionPiece[]>();
  for (const sp of pieces?.steps ?? []) {
    for (const q of sp.questions) {
      if (q.status !== "new") continue;
      const home = homeOf(q, sp);
      if (!home) continue;
      out.set(home, [...(out.get(home) ?? []), q]);
    }
  }
  return out;
}

function questionRow(q: QuestionPiece): MapRow {
  return newRow(q, { text: q.label, ...(q.ask.trim() ? { second: q.ask } : {}), tag: q.purpose });
}

/** "What the agent says" before step guidance (UX ruling 7): what the step has today. */
function saysRows(p: SetupMapSource, id: SalesStageId, content: ReturnType<typeof stepContent>): MapRow[] {
  if (id === "open") {
    const o = readOpener(p.opener);
    const rows: MapRow[] = [];
    const topics = o.topics.map((x) => x.en || x.he || "").filter(Boolean);
    if (topics.length) rows.push({ id: "says.topics", text: topics.join(" · "), info: t("map.says.topics"), status: "yours", evidence: null, actions: actionsOf("yours", { page: true }), link: { to: "opening" } });
    const q = o.question ? (o.question.en || o.question.he || "") : "";
    if (q) rows.push({ id: "says.question", text: q, info: t("map.says.question"), status: "yours", evidence: null, actions: actionsOf("yours", { page: true }), link: { to: "opening" } });
    if (!rows.length) rows.push({ id: "says.opener", text: t("map.says.opener_standard"), status: "standard", evidence: null, actions: actionsOf("standard", { page: true }), link: { to: "opening" } });
    return rows;
  }
  if (id === "quote_close" && content?.presentation) {
    const own = content.presentation.own;
    return [{ id: "says.price", text: content.presentation.text, info: t("map.says.price"), status: own ? "yours" : "standard", evidence: null, actions: actionsOf("yours") }];
  }
  // Understand and Recommend: their card, read-only here, edited on the card's page (ruling 7: Edit leaves the map).
  return (content?.cards ?? []).map((c) => ({
    id: `says.card.${c.key}`, text: DEFAULT_PLAYS[c.key].title, info: t("map.says.card"), status: c.own ? "yours" : "standard",
    evidence: null, actions: actionsOf("yours", { page: true }), link: { to: "plays", play: c.key },
  }));
}

function stepCard(p: SetupMapSource, id: SalesStageId, sp: StepPiece | undefined, newQs: QuestionPiece[], pieces: AnalysisPieces | null): MapCard {
  const flow = resolveFlow(p.flow);
  const ed = flowStepEditor(p, id);
  const s = ed.step;
  const content = stepContent(p, flow, id);
  const analysis = !!pieces;
  const allQuestions = (pieces?.steps ?? []).flatMap((x) => x.questions);

  // Goal: Open's is set by the platform (ruling 8: the lock, "Set by the platform", no Edit).
  const goalRows: MapRow[] = [];
  const locked = id === "open";
  goalRows.push({
    id: "goal", text: s.goal, status: s.ownGoal ? "yours" : "standard", evidence: null, actions: actionsOf(s.ownGoal ? "yours" : "standard", { locked }),
    ...(locked ? { locked: true as const, info: t("playbook.fixed.tag") } : {}),
  });
  if (sp?.goal?.status === "new") goalRows.push(newRow(sp.goal, { text: sp.goal.text }));

  // Questions: ONE list with a tag on each (the step's board: its fields, then its extra questions).
  const qRows: MapRow[] = (ed.board?.items ?? []).map((q) => {
    const key = "field" in q.ref ? q.ref.field : null;
    const field = key ? p.fields.find((f) => f.key === key) : undefined;
    const status: PieceStatus = field && isSeeded(field) ? "standard" : "yours";
    const support = key ? matched(allQuestions, (x) => x.key === key) : matched(allQuestions, (x) => norm(x.label) === norm(q.label));
    return {
      id: key ? `q.field.${key}` : `q.extra.${"extra" in q.ref ? q.ref.extra : 0}`, text: q.label, ...(q.example.trim() ? { second: q.example } : {}),
      status, tag: PURPOSE_OF_NEED[q.need], evidence: evidenceOf(support), actions: actionsOf(status, { menu: true }),
    };
  });
  qRows.push(...newQs.map(questionRow));

  const says = saysRows(p, id, content);
  for (const x of sp?.says ?? []) if (x.status === "new") says.push(newRow(x, { text: x.text }));

  // Ends when: the app's sentence (owner, 15 Dec: edited later through the numbers and switches behind it).
  const endsText = ed.params.length
    ? doneWhenText(id, Object.fromEntries(ed.params.filter((f) => f.param !== "afterQuestions").map((f) => [f.param, f.value])),
      (ed.params.find((f) => f.param === "afterQuestions")?.value as number | undefined) ?? QUESTION_BUDGET.default) ?? ""
    : ed.lockedDone ?? "";
  const endsOwn = ed.params.some((f) => f.value !== f.default);
  const endsRow: MapRow = {
    id: "ends", text: endsText, status: endsOwn ? "yours" : "standard", evidence: null,
    ...(ed.params.length ? { actions: actionsOf(endsOwn ? "yours" : "standard") } : { actions: [], locked: true as const, info: t("playbook.fixed.tag") }),
    ...(sp?.endsWhen?.text ? { second: t("map.ends.in_calls", { text: sp.endsWhen.text }) } : {}),
  };

  const sections = [
    section("goal", "map.section.goal", goalRows),
    section("questions", "map.section.questions", qRows, "map.section.no_questions"),
    section("says", "map.section.says", says, "map.section.says_none"),
    section("ends", "map.section.ends", [endsRow]),
  ];
  const dashed = !!sp && !sp.runnable;
  const own = sp?.ownName?.status === "new" ? sp.ownName.text : null;
  return card({
    id, tab: "conversation", number: s.number, name: s.name,
    kind: s.ownName ? kindName(id) : null, off: !s.on, seen: seenText(sp?.share), dashed,
    sections: own ? [section("goal", "map.section.name", [newRow(sp!.ownName!, { text: own })]), ...sections] : sections,
  }, analysis);
}

/** A step seen in the calls that the flow does not have (dashed until the agent can run it). */
function seenStepCard(sp: StepPiece, n: number, analysis: boolean): MapCard {
  const rows = (list: PieceBase[], text: (x: PieceBase) => string) => list.filter((x) => x.status === "new").map((x) => newRow(x, { text: text(x) }));
  const q = sp.questions.filter((x) => x.status === "new" && !x.step).map(questionRow);
  return card({
    id: `seen.${n}`, tab: "conversation", number: null, name: sp.ownName?.text || kindName(sp.kind), kind: sp.ownName?.text ? kindName(sp.kind) : null,
    off: false, seen: seenText(sp.share), dashed: !sp.runnable,
    sections: [
      section("goal", "map.section.goal", sp.goal ? rows([sp.goal], (x) => (x as typeof sp.goal & object).text) : []),
      section("questions", "map.section.questions", q, "map.section.no_questions"),
      section("says", "map.section.says", rows(sp.says, (x) => (x as (typeof sp.says)[number]).text), "map.section.says_none"),
      section("ends", "map.section.ends", sp.endsWhen ? rows([sp.endsWhen], (x) => (x as typeof sp.endsWhen & object).text) : []),
    ],
  }, analysis);
}

const OUTCOME_KEY = (o: FlowOutcome) => `map.outcome.${o}` as MessageKey;

/** "How it ends": the ending the flow runs (only "Order on the call" today), and the endings seen in the calls with their counts. */
function endingCard(pieces: AnalysisPieces | null): MapCard {
  const items = pieces?.endings.items ?? [];
  const runs: FlowOutcome = "paid_on_call";
  const rows: MapRow[] = [{ id: "ending.current", text: t(OUTCOME_KEY(runs)), info: t("map.ending.runs"), status: "standard", locked: true, evidence: null, actions: [] }];
  for (const e of items) {
    if (e.outcome === runs && e.status !== "new") {
      rows[0] = { ...rows[0]!, second: t("map.seen", { n: e.count.n, of: e.count.of }), evidence: evidenceOf(e.support) };
      continue;
    }
    rows.push({
      id: `ending.${e.outcome}`, text: t(OUTCOME_KEY(e.outcome)), second: t("map.seen", { n: e.count.n, of: e.count.of }),
      ...(e.runnable ? {} : { info: t("map.pill.not_available") }),
      // Read-only until WP9: an ending cannot be chosen here yet (ruling 9: never an action that saves nothing).
      status: e.status === "new" ? "new" : "yours", evidence: evidenceOf(e.support), actions: [],
    });
  }
  const unclear = !!pieces && items.length > 0 && pieces.endings.clear === null;
  return card({
    id: "ending", tab: "conversation", number: null, name: t("map.ending.name"), kind: null, off: false,
    seen: null, dashed: false,
    sections: [section("endings", "map.section.endings", rows, "map.section.empty", unclear ? t("map.ending.only_one") : undefined)],
  }, !!pieces, unclear);
}

// ---------------------------------------------------------------------------
// At any time
// ---------------------------------------------------------------------------

function objectionsCard(p: SetupMapSource, pieces: AnalysisPieces | null): MapCard {
  const list = pieces?.anyTime.objections ?? [];
  const rows: MapRow[] = p.objections.map((o, i) => ({
    id: `objection.${i}`, text: o.objection, second: t("map.answer", { text: o.answer }), status: "yours" as const,
    evidence: evidenceOf(matched(list, (x) => norm(x.buyerSays) === norm(o.objection))), actions: actionsOf("yours"),
  }));
  for (const x of list) {
    if (x.status !== "new") continue;
    rows.push(newRow(x, { text: x.buyerSays, ...(x.answer.trim() ? { second: t("map.answer", { text: x.answer }) } : {}), ...(x.usuallyIn ? { info: t("map.seen_in_step", { name: x.usuallyIn.name }) } : {}) }));
  }
  return card({
    id: "objections", tab: "any", number: null, name: t("map.any.objections"), kind: null, off: false, seen: null, dashed: false,
    sections: [section("objections", "map.section.objections", rows)],
  }, !!pieces);
}

/** An offer equal to the starting offers for this discount limit is Standard (offer-settings.ts defaultOffers). */
function offerRows(p: SetupMapSource): MapRow[] {
  const defaults = defaultOffers(p.maxDiscountBp);
  const stored = hasStoredOffers(p);
  const same = (o: StoredOffer) => {
    const d = defaults.find((x) => x.type === o.type);
    return !!d && d.on === o.on && (d.percentBp ?? null) === (o.percentBp ?? null) && (d.minUnits ?? null) === (o.minUnits ?? null);
  };
  return activeOffers(offersOf(p)).map((o) => {
    const status: PieceStatus = !stored || same(o) ? "standard" : "yours";
    const second = o.type === "smaller_start" ? t("map.offer.no_price") : o.type === "more_units"
      ? t("map.offer.units", { pct: (o.percentBp ?? 0) / 100, units: o.minUnits ?? 0 })
      : t("map.offer.pct", { pct: (o.percentBp ?? 0) / 100 });
    return { id: `offer.${o.type}`, text: t(`playbook.offers.type.${o.type}` as MessageKey), second, status, evidence: null, actions: actionsOf(status), link: { to: "offers" } };
  });
}

function pricesCard(p: SetupMapSource, pieces: AnalysisPieces | null): MapCard {
  const list = pieces?.anyTime.pricesAndOffers ?? [];
  const offers = offerRows(p);
  const values = salesSettingsWithTextsOf(p) as Record<string, string>;
  const atDefault = PRICES_QUOTE_SETTINGS.every((k) => values[k] === (salesSettingDef(k) as SalesSettingDef).default);
  // Ruling 15: one row for the block of four settings, opened in place with its one Save and the money confirmation.
  const prices: MapRow[] = [{
    id: "prices.quote", text: t("map.prices.row", { n: PRICES_QUOTE_SETTINGS.length }), status: atDefault ? "standard" : "yours",
    evidence: null, actions: actionsOf("yours"), link: { to: "close" },
  }];
  for (const x of list) {
    if (x.status !== "new") continue;
    (x.target === "limit" || x.target === "offer" ? offers : prices).push(newRow(x, { text: x.text }));
  }
  return card({
    id: "prices", tab: "any", number: null, name: t("map.any.prices"), kind: null, off: false, seen: null, dashed: false,
    sections: [section("offers", "map.section.offers", offers), section("prices", "map.section.prices", prices)],
  }, !!pieces);
}

function rulesCard(p: SetupMapSource, pieces: AnalysisPieces | null): MapCard {
  const list = pieces?.anyTime.rules ?? [];
  const start = defaultPlaybook("", 0);
  // Limits have no platform default in the status rule (only New or Yours); the two "when" texts are the platform's
  // starting sentences until the company changes them, so those two read as Standard until then.
  const when = (id: "offerMeetingWhen" | "handOffWhen", label: MessageKey): MapRow => {
    const value = p[id] ?? "";
    const status: PieceStatus = value.trim() === start[id] ? "standard" : "yours";
    return { id: `limit.${id}`, text: t(label), second: value.trim() || t("playbook.not_set"), status, evidence: null, actions: actionsOf(status), link: { to: "limits" } };
  };
  const limits: MapRow[] = [when("offerMeetingWhen", "playbook.meeting_when"), when("handOffWhen", "playbook.handoff_when")];
  for (const x of p.exceptions ?? []) {
    limits.push({ id: `limit.exception.${x.id}`, text: x.text, info: t("playbook.exceptions"), status: "yours", evidence: evidenceOf(matched(list, (y) => norm(y.text) === norm(x.text))), actions: actionsOf("yours"), link: { to: "limits" } });
  }
  const role = p.callRole?.trim() ?? "";
  limits.push({
    id: "limit.person", text: t("map.rules.person"), second: t("map.rules.person_line", { role: role || DEFAULT_CALL_ROLE }),
    status: role ? "yours" : "standard", evidence: null, actions: actionsOf("yours"), link: { to: "agent" },
  });
  const never: MapRow[] = (p.neverDo ?? []).map((r, i) => ({
    id: `never.${i}`, text: r, status: "yours" as const, evidence: evidenceOf(matched(list, (y) => y.target === "never" && norm(y.text) === norm(r))), actions: actionsOf("yours", { menu: true }),
  }));
  for (const x of list) {
    if (x.status !== "new") continue;
    (x.target === "never" ? never : limits).push(newRow(x, { text: x.text }));
  }
  // The platform's own rules (always on, for every company): Standard with the lock.
  never.push({ id: "never.platform", text: t("playbook.never_hint"), status: "standard", locked: true, info: t("playbook.fixed.tag"), evidence: null, actions: [] });
  return card({
    id: "rules", tab: "any", number: null, name: t("map.any.rules"), kind: null, off: false, seen: null, dashed: false,
    sections: [section("limits", "map.section.limits", limits), section("never", "map.section.never", never)],
  }, !!pieces);
}

function writesCard(p: SetupMapSource, pieces: AnalysisPieces | null): MapCard {
  const list = pieces?.anyTime.howItWrites ?? [];
  const toneDefault = defaultPlaybook("", 0).tone;
  const tone = p.tone ?? "";
  const toneStatus: PieceStatus = tone.trim() === toneDefault ? "standard" : "yours";
  const toneRows: MapRow[] = [{ id: "tone", text: tone.trim() || t("playbook.not_set"), status: toneStatus, evidence: evidenceOf(matched(list, (x) => x.target === "tone")), actions: actionsOf(toneStatus), link: { to: "agent" } }];
  const values = salesSettingsWithTextsOf(p) as Record<string, string>;
  const settings: MapRow[] = AGENT_SETTINGS.map((k) => {
    const def = salesSettingDef(k) as SalesSettingDef;
    const v = values[k] ?? def.default;
    const opt = def.options.find((o) => o.value === v);
    const own = v === OWN_TEXT_VALUE ? settingTextOf(p.settings, p.settingTexts, k) : null;
    const status: PieceStatus = v === def.default ? "standard" : "yours";
    return {
      id: `setting.${k}`, text: settingWords(k, "title", def.title), second: own ?? settingWords(k, `${v}.label`, opt?.label ?? v),
      status, evidence: null, actions: actionsOf(status), link: { to: "agent" },
    };
  });
  for (const x of list) {
    if (x.status !== "new") continue;
    (x.target === "tone" ? toneRows : settings).push(newRow(x, { text: x.text }));
  }
  return card({
    id: "writes", tab: "any", number: null, name: t("map.any.writes"), kind: null, off: false, seen: null, dashed: false,
    sections: [section("tone", "map.section.tone", toneRows), section("settings", "map.section.settings", settings)],
  }, !!pieces);
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

/**
 * The map's whole content for a playbook (the draft) and what the sources say (null: no analysis). `knowledge`: the
 * number of approved facts, for the link line to Knowledge.
 */
export function setupMapView(p: SetupMapSource, pieces: AnalysisPieces | null, opts: { knowledge?: number } = {}): SetupMapView {
  const flow = resolveFlow(p.flow);
  const v = flowView(p);
  const home = defaultFieldStep(flow);
  const asks = new Set(questionSteps(flow).map((s) => s.id as string));
  // A New question's home: its own step when it is a question step of the flow, else its piece's step (when that is
  // one), else the default home (Understand). A question of a step the flow does not have stays on that step's card.
  const newQs = newQuestionsByStep(pieces, (q, sp) => {
    if (q.step && asks.has(q.step)) return q.step;
    if (!sp.stepId) return null;
    return asks.has(sp.stepId) ? sp.stepId : home;
  });

  const conversation: MapCard[] = v.steps.map((s) => stepCard(p, s.id, pieces?.steps.find((x) => x.stepId === s.id), newQs.get(s.id) ?? [], pieces));
  // Steps seen in the calls that the flow does not have: at their usual place (before "How it ends").
  (pieces?.steps ?? []).filter((x) => !x.stepId).forEach((sp, n) => {
    const c = seenStepCard(sp, n + 1, !!pieces);
    const at = sp.usualPosition ? Math.min(Math.max(sp.usualPosition - 1, 0), conversation.length) : conversation.length;
    conversation.splice(at, 0, c);
  });
  conversation.push(endingCard(pieces));

  const any: MapCard[] = [objectionsCard(p, pieces), pricesCard(p, pieces), rulesCard(p, pieces), writesCard(p, pieces)];
  const review = (cards: MapCard[]) => cards.reduce((n, c) => n + c.toReview, 0);
  const toReview = review(conversation) + review(any);
  const bulk = [...conversation, ...any].reduce((n, c) => n + c.bulk, 0);
  const analysis = !!pieces;
  const summary = !pieces
    ? t("map.summary.none")
    : toReview === 0
      ? t(pieces.sources.total === 1 ? "map.summary.nothing_one" : "map.summary.nothing", { sources: pieces.sources.total })
      : t(pieces.sources.total === 1 ? "map.summary.review_one" : "map.summary.review", { sources: pieces.sources.total, n: toReview });
  const key = (analysis ? (["new", "yours", "standard"] as const) : (["yours", "standard"] as const)).map((status) => ({ status, text: t(`map.key.${status}` as MessageKey) }));
  return {
    analysis, summary, key,
    tabs: [
      { id: "conversation", label: t("map.tab.conversation"), count: analysis ? review(conversation) : null, cards: conversation },
      { id: "any", label: t("map.tab.any"), count: analysis ? review(any) : null, cards: any },
    ],
    toReview, bulk, elsewhere: pieces?.elsewhere.count ?? 0,
    knowledgeLine: t("map.knowledge", { n: opts.knowledge ?? 0 }),
  };
}

// ---------------------------------------------------------------------------
// URL state
// ---------------------------------------------------------------------------

export type MapState = { tab: MapTab; open: MapCard | null; show: "review" | "all" };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/**
 * The map's state from the URL (`tab`, `open`, `show`), checked against the view: an unknown tab is the conversation,
 * an unknown card opens nothing, a card of the other tab moves the tab to it. `show` opens on To review when the open
 * card has something waiting, else All; with no analysis it is always All (ruling 14).
 */
export function mapState(view: SetupMapView, sp: Record<string, string | string[] | undefined>): MapState {
  const cards = view.tabs.flatMap((x) => x.cards);
  const open = cards.find((c) => c.id === one(sp.open)) ?? null;
  const asked = one(sp.tab);
  const tab: MapTab = open ? open.tab : asked === "any" ? "any" : "conversation";
  const s = one(sp.show);
  const show = !view.analysis ? "all" : s === "all" || s === "review" ? s : open && open.toReview > 0 ? "review" : "all";
  return { tab, open, show };
}

/** The rows a section shows: in To review only the New ones. */
export function rowsShown(s: MapSection, show: MapState["show"]): MapRow[] {
  return show === "review" ? s.rows.filter((r) => r.status === "new") : s.rows;
}

/** The default `view` of Conversation flow (with the map on): Steps, unless asked for the Map. Landing on Map after an analysis is M10. */
export function flowViewParam(sp: Record<string, string | string[] | undefined>, mapOn: boolean): "steps" | "map" {
  return mapOn && one(sp.view) === "map" ? "map" : "steps";
}
