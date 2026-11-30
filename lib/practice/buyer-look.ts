/**
 * The Simulation room buyers' faces (lib/practice): one drawn avatar and one colour per look. The five platform
 * buyers' looks are keyed by persona id (BUYER_LOOKS), so a session whose stored persona snapshot predates names and
 * faces still gets them from its `persona_id`. Company buyers (lib/practice/company-buyers.ts) pick a look from the
 * whole set (LOOKS: the five plus COMPANY_LOOKS, built from a few hair shapes, skin tones and colour pairs) and store
 * its key. Platform data, not stored in the database beyond the key. Pure: no imports beyond types.
 *
 * The avatar is a 64×64 drawing (components/sas/practice/buyer-avatar.tsx): a tinted circle, shoulders in the
 * accent colour, the face, hair, eyes, brows and mouth. `tint` and `accent` are the light theme's colour pair; the
 * page's surfaces read the same pair (and a dark one) from CSS variables (components/sas/practice/practice.css,
 * `.sas-buyer--<key>`), which tests/unit/practice-buyers.test.tsx keeps in step with these values.
 */
import type { PracticePersona, PracticePersonaId } from "./types";
import { PRACTICE_PERSONA_IDS } from "./types";

export type BuyerLook = {
  /** The colour's name (docs and tests). */
  colour: string;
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

/** The hair shapes company looks are built from (the five platform shapes and two more). */
const HAIR = {
  long: BUYER_LOOKS.ready.hair,
  short: BUYER_LOOKS.price.hair,
  bun: BUYER_LOOKS.competitor.hair,
  curly: BUYER_LOOKS.partner.hair,
  bob: BUYER_LOOKS.not_now.hair,
  crop: "M20 23c1-7 6-11 12-11s11 4 12 11c-3-3-7-4-12-4s-9 1-12 4z",
  wave: "M19 27c-1-11 6-17 14-17 7 0 13 5 12 15-4-5-9-6-14-5-4 1-8 3-12 7z",
} as const;

const BROWS = { level: "M24.5 24.5h5M34.5 24.5h5", soft: "M24.5 24.8l5-.8M34.5 24l5 .8" } as const;
const MOUTH = { smile: "M27 34q5 4 10 0", slight: "M28 34.5q4 2 8 0", flat: "M28 35h8", calm: "M28 34.5q4 1.5 8 0" } as const;

/**
 * Colour pairs for company looks: light tint and accent (the data), plus the CSS's text colour and dark pair. Each
 * keeps --buyer-text at least 5:1 on its tint and on the raised surface, in both themes, like the platform five.
 */
export const COMPANY_COLOURS = {
  violet: { tint: "#ebe3fb", accent: "#6b3fc7" },
  rose: { tint: "#fbe0ea", accent: "#b0285d" },
  slate: { tint: "#e2e8f0", accent: "#475569" },
  olive: { tint: "#ecf0d4", accent: "#5c6b12" },
  indigo: { tint: "#e0e4fb", accent: "#3a46b8" },
  sky: { tint: "#d6eef8", accent: "#0b6688" },
} as const;

type CompanyColour = keyof typeof COMPANY_COLOURS;

const look = (colour: CompanyColour, hair: keyof typeof HAIR, skin: string, hairColor: string, brows: keyof typeof BROWS, mouth: keyof typeof MOUTH): BuyerLook => ({
  colour, ...COMPANY_COLOURS[colour], skin, hairColor, hair: HAIR[hair], brows: BROWS[brows], mouth: MOUTH[mouth],
});

/** Twelve more faces for company buyers: six colour pairs, seven hair shapes, seven skin tones. */
export const COMPANY_LOOKS = {
  violet_crop: look("violet", "crop", "#e8b48f", "#2b1d14", "level", "smile"),
  violet_long: look("violet", "long", "#6b4129", "#0f1420", "soft", "slight"),
  rose_bun: look("rose", "bun", "#f2c9a5", "#8a5a2b", "level", "slight"),
  rose_wave: look("rose", "wave", "#b97f55", "#1f1a17", "soft", "calm"),
  slate_short: look("slate", "short", "#f5d6bd", "#8a8a8a", "level", "flat"),
  slate_curly: look("slate", "curly", "#8d5a3b", "#1f1a17", "soft", "smile"),
  olive_bob: look("olive", "bob", "#d9a47a", "#d9b26c", "level", "slight"),
  olive_crop: look("olive", "crop", "#6b4129", "#2b1d14", "soft", "calm"),
  indigo_wave: look("indigo", "wave", "#f2c9a5", "#b5651d", "level", "smile"),
  indigo_long: look("indigo", "long", "#d9a47a", "#3a2a1e", "level", "calm"),
  sky_curly: look("sky", "curly", "#e8b48f", "#2b1d14", "soft", "slight"),
  sky_short: look("sky", "short", "#b97f55", "#0f1420", "level", "smile"),
} satisfies Record<string, BuyerLook>;

export type CompanyLookKey = keyof typeof COMPANY_LOOKS;
export type LookKey = PracticePersonaId | CompanyLookKey;

/** Every look: the five platform buyers' and the company ones (the keys `practice_buyers.look` may hold). */
export const LOOKS: Record<LookKey, BuyerLook> = { ...BUYER_LOOKS, ...COMPANY_LOOKS };

export const LOOK_KEYS = Object.keys(LOOKS) as LookKey[];
export const COMPANY_LOOK_KEYS = Object.keys(COMPANY_LOOKS) as CompanyLookKey[];

export const isLookKey = (key: string | null | undefined): key is LookKey => !!key && Object.prototype.hasOwnProperty.call(LOOKS, key);

/** A stored look or persona id as a look key (an unknown one: the first buyer's, so the page always has a face to show). */
export const lookId = (id: string | null | undefined): LookKey => (isLookKey(id) ? id : PRACTICE_PERSONA_IDS[0]);

export const buyerLook = (id: string | null | undefined): BuyerLook => LOOKS[lookId(id)];

/**
 * The look key of a stored persona: a company buyer's own `look`, else its template id (every snapshot has one),
 * else the session's `persona_id`.
 */
export const personaLookKey = (p: Pick<PracticePersona, "templateId" | "look">, personaId?: string | null): LookKey =>
  isLookKey(p.look) ? p.look : isLookKey(p.templateId) ? p.templateId : lookId(personaId);

/** The persona's face and colour. */
export const personaLook = (p: Pick<PracticePersona, "templateId" | "look">): BuyerLook => LOOKS[personaLookKey(p)];
