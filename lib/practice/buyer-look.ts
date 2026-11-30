/**
 * The Simulation room buyers' faces (lib/practice): one drawn avatar and one colour per persona template, keyed by
 * persona id, so a session whose stored persona snapshot predates names and faces still gets them from its
 * `persona_id`. Platform data, not stored in the database. Pure: no imports beyond types.
 *
 * The avatar is a 64×64 drawing (components/sas/practice/buyer-avatar.tsx): a tinted circle, shoulders in the
 * accent colour, the face, hair, eyes, brows and mouth. `tint` and `accent` are the light theme's colour pair; the
 * page's surfaces read the same pair (and a dark one) from CSS variables (components/sas/practice/practice.css,
 * `.sas-buyer--<id>`), which tests/unit/practice-buyers.test.tsx keeps in step with these values.
 */
import type { PracticePersona, PracticePersonaId } from "./types";
import { PRACTICE_PERSONA_IDS } from "./types";

export type BuyerLook = {
  /** The colour's name (docs and tests). */
  colour: "green" | "amber" | "blue" | "teal" | "coral";
  /** Light theme: the tinted surface and the accent (shoulders, rings, the type line). */
  tint: string;
  accent: string;
  skin: string;
  hairColor: string;
  /** SVG path data in the 64×64 box. */
  hair: string;
  brows: string;
  mouth: string;
};

export const BUYER_LOOKS: Record<PracticePersonaId, BuyerLook> = {
  // Long hair, smile.
  ready: {
    colour: "green", tint: "#d8f0e0", accent: "#1d7a35", skin: "#f2c9a5", hairColor: "#3a2a1e",
    hair: "M18 31c-2-14 6-21 14-21s16 7 14 21c-2-7-6-11-14-11s-12 4-14 11z", brows: "M24.5 24.5h5M34.5 24.5h5", mouth: "M27 34q5 4 10 0",
  },
  // Short hair, one raised brow, flat mouth.
  price: {
    colour: "amber", tint: "#fdecc8", accent: "#a15c07", skin: "#d9a47a", hairColor: "#1f1a17",
    hair: "M19 25c0-9 6-14 13-14s13 5 13 14c-3-5-7-7-13-7s-10 2-13 7z", brows: "M24.5 25l5-1.5M34.5 23.5h5", mouth: "M28 35h8",
  },
  // Hair in a bun, slight smile.
  competitor: {
    colour: "blue", tint: "#dbe7fb", accent: "#2357d0", skin: "#b97f55", hairColor: "#0f1420",
    hair: "M19 27c-1-10 5-16 13-16s14 6 13 16c-3-6-7-8-13-8s-10 2-13 8zM27 9a5 5 0 1 0 10 0a5 5 0 1 0-10 0z", brows: "M24.5 24.5h5M34.5 24.5h5", mouth: "M28 34.5q4 2 8 0",
  },
  // Curly hair, thoughtful.
  partner: {
    colour: "teal", tint: "#d3eeec", accent: "#0f6f6c", skin: "#f5d6bd", hairColor: "#b5651d",
    hair: "M18 26c-1-10 6-16 14-16s15 6 14 16c-2-4-4-6-7-6s-4 2-7 2-4-2-7-2-5 2-7 6z", brows: "M24.5 24.8l5-.8M34.5 24l5 .8", mouth: "M28 34.5q4 1.5 8 0",
  },
  // Bob, frown.
  not_now: {
    colour: "coral", tint: "#fbdfd6", accent: "#b23a22", skin: "#8d5a3b", hairColor: "#2b1d14",
    hair: "M17 34c-2-16 6-24 15-24s17 8 15 24h-4c1-10-3-15-11-15s-12 5-11 15z", brows: "M24.5 23.5l5 1.5M34.5 25l5-1.5", mouth: "M28 36q4-2.5 8 0",
  },
};

/** A stored persona id as one of the five (an unknown id: the first, so the page always has a face to show). */
export const lookId = (id: string | null | undefined): PracticePersonaId =>
  (PRACTICE_PERSONA_IDS as readonly string[]).includes(id ?? "") ? (id as PracticePersonaId) : PRACTICE_PERSONA_IDS[0];

export const buyerLook = (id: string | null | undefined): BuyerLook => BUYER_LOOKS[lookId(id)];

/** The persona's face and colour: from the snapshot's template id (every snapshot has one). */
export const personaLook = (p: Pick<PracticePersona, "templateId">): BuyerLook => buyerLook(p.templateId);
