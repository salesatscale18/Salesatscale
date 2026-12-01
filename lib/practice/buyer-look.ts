/**
 * The Simulation room characters' faces (lib/practice): one drawn avatar and one colour per character, keyed by
 * character id (lib/practice/characters.ts). The five faces of the version 1 buyers live on as characters (same hair,
 * skin and colour: ready → maya, price → daniel, competitor → priya, partner → tom, not_now → noa); `lookId` maps an
 * old session's persona id to its character, so past sessions keep their face. Platform data, not stored in the
 * database. Pure: no imports beyond types.
 *
 * The avatar is a 64×64 drawing (components/sas/practice/buyer-avatar.tsx): a tinted circle, shoulders in the
 * accent colour, the face, hair, eyes, brows and mouth. Each character has a resting expression that fits the
 * temperament (`brows`, `mouth`) and every face can show the neutral one (NEUTRAL_FACE) while the character is hidden
 * ("Surprise me"). `tint` and `accent` are the light theme's colour pair; the page's surfaces read the same pair (and a
 * dark one) from CSS variables (components/sas/practice/practice.css, `.sas-buyer--<id>`), which
 * tests/unit/practice-buyers.test.tsx keeps in step with these values.
 */
import type { CharacterId, PracticeSnapshot } from "./types";
import { CHARACTER_IDS, isCharacterId, isRecipe } from "./types";
import { V1_CHARACTER } from "./characters";

export type BuyerLook = {
  /** The colour's name (docs and tests). */
  colour: "green" | "amber" | "blue" | "teal" | "coral" | "slate";
  /** Light theme: the tinted surface and the accent (shoulders, rings, the type line). */
  tint: string;
  accent: string;
  skin: string;
  hairColor: string;
  /** SVG path data in the 64×64 box. */
  hair: string;
  /** The resting expression. */
  brows: string;
  mouth: string;
};

/** The expression every face shows while the character is hidden: level brows, a closed, even mouth. */
export const NEUTRAL_FACE = { brows: "M24.5 24.5h5M34.5 24.5h5", mouth: "M28.5 35q3.5 .8 7 0" } as const;

export const BUYER_LOOKS: Record<CharacterId, BuyerLook> = {
  // Long hair; polite and reserved: a small, slightly shy smile.
  maya: {
    colour: "green", tint: "#d8f0e0", accent: "#1d7a35", skin: "#f2c9a5", hairColor: "#3a2a1e",
    hair: "M18 31c-2-14 6-21 14-21s16 7 14 21c-2-7-6-11-14-11s-12 4-14 11z", brows: "M24.5 24.8l5-.8M34.5 24l5 .8", mouth: "M28 34.5q4 2 8 0",
  },
  // Curly hair; friendly and talkative: a wide smile.
  tom: {
    colour: "teal", tint: "#d3eeec", accent: "#0f6f6c", skin: "#f5d6bd", hairColor: "#b5651d",
    hair: "M18 26c-1-10 6-16 14-16s15 6 14 16c-2-4-4-6-7-6s-4 2-7 2-4-2-7-2-5 2-7 6z", brows: "M24.5 24.5h5M34.5 24.5h5", mouth: "M27 34q5 4 10 0",
  },
  // Short hair; careful and exact: one raised brow, flat mouth.
  daniel: {
    colour: "amber", tint: "#fdecc8", accent: "#a15c07", skin: "#d9a47a", hairColor: "#1f1a17",
    hair: "M19 25c0-9 6-14 13-14s13 5 13 14c-3-5-7-7-13-7s-10 2-13 7z", brows: "M24.5 25l5-1.5M34.5 23.5h5", mouth: "M28 35h8",
  },
  // Hair in a bun; a negotiator: a knowing half smile, one brow up.
  priya: {
    colour: "blue", tint: "#dbe7fb", accent: "#2357d0", skin: "#b97f55", hairColor: "#0f1420",
    hair: "M19 27c-1-10 5-16 13-16s14 6 13 16c-3-6-7-8-13-8s-10 2-13 8zM27 9a5 5 0 1 0 10 0a5 5 0 1 0-10 0z", brows: "M24.5 24.5h5M34.5 24l5-.8", mouth: "M28 35q5 1.5 8-1",
  },
  // Bob; busy and sceptical: a frown.
  noa: {
    colour: "coral", tint: "#fbdfd6", accent: "#b23a22", skin: "#8d5a3b", hairColor: "#2b1d14",
    hair: "M17 34c-2-16 6-24 15-24s17 8 15 24h-4c1-10-3-15-11-15s-12 5-11 15z", brows: "M24.5 23.5l5 1.5M34.5 25l5-1.5", mouth: "M28 36q4-2.5 8 0",
  },
  // Short dark hair; blunt and impatient: low, straight brows and a tight mouth.
  omar: {
    colour: "slate", tint: "#dde5f0", accent: "#3d5a80", skin: "#c68e63", hairColor: "#1f1a17",
    hair: "M20 23c1-7 6-11 12-11s11 4 12 11c-3-3-7-4-12-4s-9 1-12 4z", brows: "M24.5 25h5M34.5 25h5", mouth: "M28.5 35.5h7",
  },
};

/**
 * A stored id as a character's look: a character id, or a version 1 persona id (its character). An unknown id: the
 * first character's, so the page always has a face to show.
 */
export function lookId(id: string | null | undefined): CharacterId {
  if (isCharacterId(id)) return id;
  if (id && Object.prototype.hasOwnProperty.call(V1_CHARACTER, id)) return V1_CHARACTER[id as keyof typeof V1_CHARACTER];
  return CHARACTER_IDS[0];
}

export const buyerLook = (id: string | null | undefined): BuyerLook => BUYER_LOOKS[lookId(id)];

/** A snapshot's character (version 2) or its version 1 template's character, else the session's `persona_id`. */
export const snapshotLookId = (p: PracticeSnapshot, personaId?: string | null): CharacterId =>
  isRecipe(p) ? lookId(p.character.id) : lookId(p.templateId ?? personaId);

/** The snapshot's face and colour. */
export const personaLook = (p: PracticeSnapshot): BuyerLook => BUYER_LOOKS[snapshotLookId(p)];
