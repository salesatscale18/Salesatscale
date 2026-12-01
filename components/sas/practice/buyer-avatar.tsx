import { useId } from "react";
import { buyerLook, lookId, NEUTRAL_FACE } from "@/lib/practice/buyer-look";
import { CHARACTERS, characterLabel } from "@/lib/practice/characters";
import { t } from "@/lib/i18n";
import "./practice.css";

/**
 * A Simulation room character's face (lib/practice/buyer-look.ts): an inline 64×64 drawing, server-renderable, sized by
 * `size`, with the character's resting expression, or the neutral one (`neutral`) while the character is hidden.
 * An illustration with its own fixed colours (the same in both themes, like a photo). With `label` it is an
 * image named by the buyer's name and the character's gender ("Maya, a woman"); without, it is decoration
 * (`aria-hidden`), for places that write the name beside it.
 */
export function BuyerAvatar({ personaId, size = 64, label, className, neutral }: {
  /** A character id (or a version 1 session's persona id: its character's face). */
  personaId: string;
  /** The neutral expression ("Surprise me": the temperament is hidden until the scorecard). */
  neutral?: boolean;
  size?: number;
  /** The buyer's name, when the avatar is the only thing that names them. */
  label?: string;
  className?: string;
}) {
  const l = buyerLook(personaId);
  const face = neutral ? NEUTRAL_FACE : l;
  // The shoulders are cut to the circle (a unique id per avatar: several are on one page).
  const clip = `buyer-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const a11y = label ? { role: "img", "aria-label": characterLabel({ name: label, gender: CHARACTERS[lookId(personaId)].gender }) } : { "aria-hidden": true as const, focusable: "false" as const };
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={`sas-buyer-avatar${className ? ` ${className}` : ""}`} data-buyer-avatar={lookId(personaId)} {...(neutral ? { "data-buyer-neutral": "" } : {})} {...a11y}>
      <clipPath id={clip}><circle cx="32" cy="32" r="32" /></clipPath>
      <circle cx="32" cy="32" r="32" fill={l.tint} />
      <path d="M12 64c0-12 9-18 20-18s20 6 20 18z" fill={l.accent} clipPath={`url(#${clip})`} />
      <circle cx="32" cy="28" r="13" fill={l.skin} />
      <path d={l.hair} fill={l.hairColor} />
      <circle cx="27" cy="28" r="1.6" fill="#0f1420" />
      <circle cx="37" cy="28" r="1.6" fill="#0f1420" />
      <path d={face.brows} fill="none" stroke="#0f1420" strokeWidth="1.6" strokeLinecap="round" />
      <path d={face.mouth} fill="none" stroke="#0f1420" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Where the gender mark goes (owner, 1 Dec 2026: "name" ships; "face" is the compared alternative, kept available):
 * "name": the sign (Venus or Mars, about 14px, in the character's text colour, no circle) directly after the name on
 * the same line; "face": a small round badge on the lower end corner of the face. Flip this one constant to switch
 * every place that shows a character at 40px or larger (the start cards, the voice room stage, the chat and scorecard
 * headers). Small list avatars (history, coverage) have no mark.
 */
export const GENDER_MARK_PLACEMENT: "name" | "face" = "name";

const VENUS = "M12 14a5 5 0 1 0 0-10a5 5 0 0 0 0 10zM12 14v7M9 18h6";
const MARS = "M10 19a5 5 0 1 0 0-10a5 5 0 0 0 0 10zM13.6 10.4L20 4M15 4h5v5";

/** The character's gender sign: an inline stroke icon in the character's text colour, named "a woman" / "a man". */
export function GenderSign({ personaId, size = 14, className }: { personaId: string; size?: number; className?: string }) {
  const id = lookId(personaId);
  const woman = CHARACTERS[id].gender === "woman";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"
      role="img" aria-label={t(woman ? "practice.gender.woman" : "practice.gender.man")}
      className={`sas-psign sas-buyer--${id}${className ? ` ${className}` : ""}`} data-gender-mark={woman ? "woman" : "man"}>
      <path d={woman ? VENUS : MARS} />
    </svg>
  );
}

/**
 * A character's face with the gender mark when it sits on the face (GENDER_MARK_PLACEMENT "face"): a badge (white
 * fill, a 2px ring in the character's tint) on the lower end corner, centred on the circle's edge. The face itself is
 * decoration here: the name is written beside it and the sign carries the gender (named once).
 */
export function CharacterFace({ personaId, size, neutral }: { personaId: string; size: number; neutral?: boolean }) {
  const face = <BuyerAvatar personaId={personaId} size={size} neutral={neutral} />;
  if (GENDER_MARK_PLACEMENT !== "face") return <span className="sas-pface" data-face-size={size}>{face}</span>;
  const badge = Math.min(40, Math.max(18, Math.round(size * 0.29)));
  // The badge's centre on the circle's edge at 45° (0.146 of the size from the corner), as a share of the face.
  const at = `${(((size * 0.146 - badge / 2 - 2) / size) * 100).toFixed(1)}%`;
  return (
    <span className="sas-pface" data-face-size={size}>
      {face}
      <span className={`sas-pface__badge sas-buyer--${lookId(personaId)}`} style={{ width: badge, height: badge, insetInlineEnd: at, insetBlockEnd: at }}>
        <GenderSign personaId={personaId} size={Math.round(badge * 0.54)} />
      </span>
    </span>
  );
}

/** The sign after a character's name (GENDER_MARK_PLACEMENT "name"); nothing when the mark sits on the face. */
export function NameMark({ personaId }: { personaId: string }) {
  return GENDER_MARK_PLACEMENT === "name" ? <GenderSign personaId={personaId} className="sas-psign--name" /> : null;
}

/** The difficulty pill (Easy green, Medium amber, Hard red), the same on every Simulation room view. */
export function DifficultyPill({ difficulty, label }: { difficulty: "easy" | "medium" | "hard"; label: string }) {
  const tone = difficulty === "hard" ? " sas-pill--danger" : difficulty === "medium" ? " sas-pill--warning" : " sas-pill--success";
  return <span className={`sas-pill${tone}`} data-difficulty={difficulty}>{label}</span>;
}
