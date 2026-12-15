/**
 * The setup map's data contract (build plan section 2.2, 15 Dec 2026): what the sources say, as pieces, for the map to
 * lay over the draft playbook (lib/agent/setup-map.ts setupMapView). The Analysis session owns the provider that
 * returns them (today a stub over the waiting suggestions: lib/agent/setup-map-pieces.ts); MVP owns the view model.
 * Types only: no code, nothing here is read by the agent.
 *
 * With no analysis the provider returns `null` and the map still works (every piece Yours or Standard).
 */
import type { PlayKey } from "@/db/schema";
import type { FlowOutcome, StepId, StepKind } from "@/lib/sales-core/flow";
import type { MergeOutcome } from "@/lib/pipeline/merge";

/** new: found in the sources, waiting. yours: accepted or written by the company. standard: the platform default. */
export type PieceStatus = "new" | "yours" | "standard";

/** Counted facts only, never a percentage. null: nothing from the sources stands behind this piece. */
export type Support =
  | { unit: "calls"; n: number; of: number } // "Seen in 2 of 3 calls"; the evidence says "2 calls" / "1 call"
  | { unit: "documents"; n: number } // "1 document" (file, note, website page)
  | null;

export type Quote = {
  sourceId: string;
  sourceTitle: string; // "Call with Kessler Auto"
  sourceKind: "call" | "file" | "text" | "website";
  locator: string; // "01:57" or "Contracts"
  locatorKind: "minute" | "section";
  quote: string;
  /** The transcript at that spot; null: the source was deleted. */
  href: string | null;
};

/** Why a piece cannot be accepted in bulk; absent: it can. Same rule as lib/pipeline/risk.ts. */
export type Alone = "money_or_legal" | "replaces_your_text" | "whole_card";

/** A mark from the source flags (later): the sentence is the row's muted second line. */
export type PieceFlag = { kind: "source_changed" | "source_deleted" | "no_longer_true"; sentence: string };

export type PieceBase = {
  /** Stable from one analysis to the next (lib/pipeline/identity.ts targetKey). The row's id. */
  id: string;
  status: PieceStatus;
  support: Support;
  quotes: Quote[];
  /** The waiting suggestion behind a "new" piece: what Accept / Remove / Edit act on. */
  suggestionId?: string;
  /** "Accept all seen in 2 calls or more": yes or no for this piece. False when `alone` is set. */
  seenTwice: boolean;
  alone?: Alone;
  /** What accepting would replace, or why it will not fit (lib/pipeline/merge.ts MergeOutcome). */
  merge?: MergeOutcome;
  flag?: PieceFlag;
};

export type TextPiece = PieceBase & { text: string };

export type QuestionPurpose = "quote" | "pitch" | "understand" | "form";

export type QuestionPiece = PieceBase & {
  /** The playbook field key once it is in the playbook; absent on a new one. */
  key?: string;
  label: string; // "Number of locations"
  ask: string; // "How many locations do you have?"
  purpose: QuestionPurpose;
  /** Its home step. Absent: the step piece it is listed under, else the default home (Understand). */
  step?: StepId;
};

export type ObjectionPiece = PieceBase & {
  buyerSays: string;
  /** Today one text. Ordered moves when the analysis and the store have them (G16). */
  answer: string;
  moves?: { text: string; offer?: true }[];
  /** Information only ("Seen in Present"). */
  usuallyIn?: { step: StepId | StepKind; name: string };
  /** The platform card it belongs to, when the analysis names one. */
  play?: PlayKey;
};

export type StepPiece = {
  /** A step of the flow, or absent for one seen in the calls that the flow does not have. */
  stepId?: StepId;
  kind: StepKind;
  /** "Site survey booking"; null: the platform's name. */
  ownName: (PieceBase & { text: string }) | null;
  /** "Seen in 3 of 4 calls". */
  share: { n: number; of: number } | null;
  /** Its usual place in the calls, 1.. */
  usualPosition: number | null;
  /** Can the agent run it today? Decided by code (validateFlow, and callRunsFlow for a company that takes calls). */
  runnable: boolean;
  notRunnable?: "kind_not_built" | "order_not_built" | "ending_not_built" | "calls_cannot_run";
  /** Set when it fits no platform kind: the one-sentence reason, and the suggestion the choices act on. */
  proposedOwn?: { reason: string; suggestionId: string };
  goal: TextPiece | null;
  /** What ended it in the calls, as information. */
  endsWhen: TextPiece | null;
  questions: QuestionPiece[];
  /** The reps' own aims and lines for this step. */
  says: TextPiece[];
};

export type EndingPiece = PieceBase & { outcome: FlowOutcome; count: { n: number; of: number }; runnable: boolean };

export type PricesPiece = TextPiece & { target: "limit" | "offer" | "price_setting" | "quote_text" };
export type RulePiece = TextPiece & { target: "limit" | "never" };
export type WritesPiece = TextPiece & { target: "tone" | "setting"; settingKey?: string; option?: string };

export type AnalysisPieces = {
  run: { id: string; finishedAt: string };
  /** "from 7 sources". */
  sources: { total: number; calls: number; documents: number };
  /** In the usual order. */
  steps: StepPiece[];
  /** `clear`: null with items shows "No clear ending" (until WP9 makes "Choose one" save). */
  endings: { items: EndingPiece[]; clear: FlowOutcome | null };
  anyTime: {
    objections: ObjectionPiece[];
    pricesAndOffers: PricesPiece[];
    /**
     * Rules: the limits (offer a meeting when, hand off when, approved exceptions) and never-do rules. The plan's
     * `neverDo` list, widened to the Rules card of the UX rulings (G22: Limits + Never do).
     */
    rules: RulePiece[];
    howItWrites: WritesPiece[];
  };
  /** Suggestions the map has no place for yet (catalog names, opener, card facts, the sales goal): counted, linked to the list page. */
  elsewhere: { count: number };
};
