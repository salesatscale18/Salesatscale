"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { Icon } from "@/components/sas/icon";

/** The localStorage key of the viewer's open/closed choice for the Overview's essentials fold (per account). */
export const essentialsFoldKey = (slug: string) => `sas.overview.essentials.${slug}`;

/** The stored choice ("1" open, "0" closed); anything else (nothing stored, unreadable) keeps the default. */
export function storedOpen(raw: string | null, fallback: boolean): boolean {
  return raw === "1" ? true : raw === "0" ? false : fallback;
}

/**
 * The Overview's "Minimum to go live" block as one quiet line (owner, 6 Dec 2026: "too much text"): the count line is a
 * real button (aria-expanded, aria-controls) with a chevron; the open essentials, "Later is fine" and the assistant line
 * sit below it, hidden until opened. Closed by default; the viewer's choice is remembered per account (localStorage)
 * and applied after mount, so the first render always matches the server's. Same pattern as the test lab's folds.
 */
export function EssentialsFold({ slug, line, defaultOpen = false, data, children }: {
  slug: string;
  line: string;
  defaultOpen?: boolean;
  /** Data attributes on the block (kept for tests and scripts). */
  data?: Record<`data-${string}`, string>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const bodyId = `sas-ess-fold-${uid}`;
  useEffect(() => {
    let raw: string | null = null;
    try { raw = window.localStorage.getItem(essentialsFoldKey(slug)); } catch { raw = null; }
    // Applied after mount on purpose: the server cannot know the viewer's stored choice.
    setOpen(storedOpen(raw, defaultOpen));
  }, [slug, defaultOpen]);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      window.localStorage.setItem(essentialsFoldKey(slug), next ? "1" : "0");
    } catch {
      // No storage (private window, blocked site data): the choice lasts until the page reloads.
    }
  };
  return (
    <div className="sas-ess-fold" data-essentials-fold="" data-open={open ? "" : undefined} {...data}>
      <button type="button" className="sas-ess-fold__btn" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
        <strong data-essentials-line="">{line}</strong>
        <Icon name="chevron-down" className="sas-ess-fold__chev" />
      </button>
      <div id={bodyId} className="sas-ess-fold__body" hidden={!open}>{children}</div>
    </div>
  );
}
