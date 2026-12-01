import { useId } from "react";
import { buyerLook, lookId, NEUTRAL_FACE } from "@/lib/practice/buyer-look";
import { CHARACTERS, characterLabel } from "@/lib/practice/characters";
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

/** The difficulty pill (Easy green, Medium amber, Hard red), the same on every Simulation room view. */
export function DifficultyPill({ difficulty, label }: { difficulty: "easy" | "medium" | "hard"; label: string }) {
  const tone = difficulty === "hard" ? " sas-pill--danger" : difficulty === "medium" ? " sas-pill--warning" : " sas-pill--success";
  return <span className={`sas-pill${tone}`} data-difficulty={difficulty}>{label}</span>;
}
