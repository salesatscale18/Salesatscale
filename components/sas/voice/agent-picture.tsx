import { useId } from "react";
import { Icon } from "@/components/sas/icon";
import type { AgentPicture } from "@/lib/voice/agent-picture";
import "./live-call-stage.css";

/**
 * The agent's picture (Voice settings › Agent picture, lib/voice/agent-picture.ts): the sparkles icon on the accent
 * circle, the seller's logo tile (initials on the brand colour, as the chat header), one of three drawn faces, or a
 * photo (Avatar 4, public/agents/avatar-4.webp: 512×512, transparent outside a circle; never tinted or overlaid).
 * The faces are original, friendly and gender-neutral, drawn in the same simple 64×64 vector style as the Simulation
 * room's characters (components/sas/practice/buyer-avatar.tsx), with their own fixed colours (like a photo): each has
 * its own hair and skin tone. Decoration: the agent's name is always written beside it.
 */
type Face = { tint: string; accent: string; skin: string; hairColor: string; hair: string; brows: string; mouth: string };

export const AGENT_FACES: Record<"avatar1" | "avatar2" | "avatar3", Face> = {
  // Short side-swept hair, light skin.
  avatar1: {
    tint: "#dbe7fb", accent: "#3d63c9", skin: "#f3d3b8", hairColor: "#6b4226",
    hair: "M19 27c-1-11 5-17 13-17s14 5 14 14c-4-5-9-6-14-5c-5 1-9 3-13 8z",
    brows: "M24.5 24.2h5M34.5 23.8l5 .4", mouth: "M27.5 34.5q4.5 3 9 0",
  },
  // A rounded crop of tight curls, deep skin.
  avatar2: {
    tint: "#fdecc8", accent: "#b86a12", skin: "#8a5536", hairColor: "#1f1a17",
    hair: "M17 28c-3-13 5-21 15-21s18 8 15 21c-2-5-6-8-15-8s-13 3-15 8z",
    brows: "M24.5 24h5M34.5 24h5", mouth: "M27 34q5 3.5 10 0",
  },
  // A short bob with a fringe, medium skin, auburn hair.
  avatar3: {
    tint: "#d3eeec", accent: "#127a72", skin: "#d6a06c", hairColor: "#a4472a",
    hair: "M17 33c-2-15 5-22 15-22s17 7 15 22h-3c0-5-1-9-3-11c-3 1-7 2-11 2s-7-1-9-2c-2 2-3 6-3 11z",
    brows: "M24.5 24.5l5-.6M34.5 23.9l5 .6", mouth: "M28 34.5q4 2.5 8 0",
  },
};

export function AgentFace({ face, size = 64 }: { face: keyof typeof AGENT_FACES; size?: number }) {
  const l = AGENT_FACES[face];
  const clip = `agent-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className="lcs-face" aria-hidden="true" focusable="false" data-agent-face={face}>
      <clipPath id={clip}><circle cx="32" cy="32" r="32" /></clipPath>
      <circle cx="32" cy="32" r="32" fill={l.tint} />
      <path d="M12 64c0-12 9-18 20-18s20 6 20 18z" fill={l.accent} clipPath={`url(#${clip})`} />
      <circle cx="32" cy="28" r="13" fill={l.skin} />
      <path d={l.hair} fill={l.hairColor} />
      <circle cx="27" cy="28" r="1.6" fill="#0f1420" />
      <circle cx="37" cy="28" r="1.6" fill="#0f1420" />
      <path d={l.brows} fill="none" stroke="#0f1420" strokeWidth="1.6" strokeLinecap="round" />
      <path d={l.mouth} fill="none" stroke="#0f1420" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The picture in a round box that fills its parent (sized by CSS): `initials` for the logo tile. Colours come from the
 * box's CSS variables (--lcs-accent for the sparkle, --lcs-logo for the logo tile, falling back to the brand colour).
 */
export function AgentPictureView({ picture, initials }: { picture: AgentPicture; initials: string }) {
  if (picture === "logo") return <span className="lcs-pic lcs-pic--logo" aria-hidden="true" data-agent-picture="logo"><span className="lcs-pic__initials">{initials}</span></span>;
  if (picture === "sparkle") return <span className="lcs-pic lcs-pic--sparkle" aria-hidden="true" data-agent-picture="sparkle"><Icon name="sparkles" /></span>;
  if (picture === "avatar4") {
    // A static public asset in a fixed round frame: a plain <img> (next/image adds nothing here).
    // eslint-disable-next-line @next/next/no-img-element
    return <span className="lcs-pic lcs-pic--photo" aria-hidden="true" data-agent-picture="avatar4"><img className="lcs-photo" src="/agents/avatar-4.webp" alt="" /></span>;
  }
  return <span className="lcs-pic lcs-pic--face" aria-hidden="true" data-agent-picture={picture}><AgentFace face={picture} /></span>;
}
