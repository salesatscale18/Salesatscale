"use client";

import { useEffect } from "react";

type Box = { getBoundingClientRect(): { top: number; bottom: number }; scrollIntoView(o?: ScrollIntoViewOptions): void };
type Pane = { scrollTop: number; scrollHeight: number };

/**
 * Show the open test chat at its latest message with the message box in view (owner, 29 Nov 2026): the
 * conversation area (its own scroll area, sas.css .lab-chat) goes to its end, and the chat card, which is at most
 * the viewport's height, is scrolled into view when part of it is off screen. Pure enough to unit-test with fakes.
 */
export function showLatest(card: Box | null, pane: Pane | null, viewportHeight: number): "shown" | "in_view" | null {
  if (!card || !pane) return null;
  pane.scrollTop = pane.scrollHeight;
  const r = card.getBoundingClientRect();
  if (r.top >= 0 && r.bottom <= viewportHeight) return "in_view";
  card.scrollIntoView({ block: "nearest" });
  return "shown";
}

/**
 * Runs when a chat opens and after each new message (the page keys it by the latest message), and once more on the
 * next frame: after the router's own scroll to #end, which would leave the card's top above the screen.
 */
export function LabScrollEnd() {
  useEffect(() => {
    const run = () => {
      const card = document.querySelector<HTMLElement>(".lab-chat");
      showLatest(card, card?.querySelector<HTMLElement>(".sas-chat") ?? null, window.innerHeight);
    };
    run();
    const id = requestAnimationFrame(run);
    return () => cancelAnimationFrame(id);
  }, []);
  return <span data-lab-scroll-end="" hidden />;
}
