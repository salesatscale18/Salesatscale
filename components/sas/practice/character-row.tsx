"use client";
import { useEffect, useRef, type ReactNode } from "react";

/**
 * The start view's character cards (app/app/[account]/practice/start-view.tsx): the grid, which on a phone is a
 * horizontal scroll row with scroll snap (practice.css). Without JS it is a plain scroll row; with JS the selected card
 * is brought fully into view inside the row on load (a restored form) and on every selection (arrow keys move the
 * radio off screen). Only the row scrolls, never the page; no smooth scrolling with prefers-reduced-motion.
 */
export function CharacterRow({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = ref.current;
    if (!row) return;
    const reveal = (smooth: boolean) => {
      const card = row.querySelector('input[name="character"]:checked')?.closest<HTMLElement>(".sas-pcard");
      if (!card || row.scrollWidth <= row.clientWidth) return;
      const r = row.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(row).scrollPaddingInlineStart) || 0;
      // Physical deltas, so this works the same in RTL.
      const delta = c.left < r.left + pad ? c.left - r.left - pad : c.right > r.right - pad ? c.right - r.right + pad : 0;
      if (!delta) return;
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      row.scrollBy({ left: delta, behavior: smooth && !still ? "smooth" : "auto" });
    };
    reveal(false);
    const onChange = (e: Event) => { if ((e.target as HTMLInputElement).name === "character") reveal(true); };
    row.addEventListener("change", onChange);
    return () => row.removeEventListener("change", onChange);
  }, []);
  return <div ref={ref} className="sas-pcards" data-practice-cards="">{children}</div>;
}
