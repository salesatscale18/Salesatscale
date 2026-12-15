"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { applyStored, foldStoreKey, type LabPhase, type LabSectionId } from "./panel-facts";

/** At phone width the panel sits below the conversation and every section starts closed. */
const PHONE = "(max-width: 767px)";

function readStore(phase: LabPhase): string | null {
  try {
    return window.localStorage.getItem(foldStoreKey(phase));
  } catch {
    return null;
  }
}

function remember(phase: LabPhase, id: LabSectionId, open: boolean) {
  try {
    const raw = window.localStorage.getItem(foldStoreKey(phase));
    let v: Record<string, unknown> = {};
    try { v = raw ? (JSON.parse(raw) as Record<string, unknown>) ?? {} : {}; } catch { v = {}; }
    window.localStorage.setItem(foldStoreKey(phase), JSON.stringify({ ...(typeof v === "object" ? v : {}), [id]: open }));
  } catch {
    // No storage (private window, blocked site data): the choice lasts until the page reloads.
  }
}

/**
 * One foldable section of the test lab's side panel (lab-panel.tsx). The header is a real button (aria-expanded,
 * aria-controls) with the title, an optional pill, a one-line summary and a chevron. The server renders the phase's
 * default; after mount the viewer's remembered choice for this phase (localStorage, per phase) or the phone default
 * applies, so the first render always matches the server's.
 */
export function LabFold({ id, phase, defaultOpen, title, pill, summary, className, data, children }: {
  id: LabSectionId;
  phase: LabPhase;
  /** Open by default on a wide screen (lib: panel-facts.ts defaultOpen). */
  defaultOpen: boolean;
  title: string;
  pill?: ReactNode;
  summary: ReactNode;
  className?: string;
  /** Extra data attributes on the section (kept for tests and scripts). */
  data?: Record<`data-${string}`, string>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const headId = `lab-fold-${id}-${uid}`;
  const bodyId = `lab-fold-${id}-body-${uid}`;
  useEffect(() => {
    let phone = false;
    try { phone = window.matchMedia(PHONE).matches; } catch { phone = false; }
    const base = { version: false, test: false, call: false, deal: false, trace: false, recent: false, versions: false, [id]: phone ? false : defaultOpen };
    // Applied after mount on purpose: the server cannot know the viewer's stored choice or screen width.
    setOpen(applyStored(base, readStore(phase))[id]);
  }, [id, phase, defaultOpen]);
  return (
    <section className={`sas-panel lab-fold${className ? ` ${className}` : ""}`} aria-labelledby={headId} data-lab-section={id} data-open={open ? "" : undefined} {...data}>
      <h2 className="lab-fold__h">
        <button
          type="button" id={headId} className="lab-fold__btn" aria-expanded={open} aria-controls={bodyId}
          onClick={() => { const next = !open; setOpen(next); remember(phase, id, next); }}
        >
          <span className="lab-fold__text">
            <span className="lab-fold__title"><span className="sas-heading">{title}</span>{pill}</span>
            <span className="sas-small lab-fold__sum" data-lab-summary="">{summary}</span>
          </span>
          <Icon name="chevron-down" className="lab-fold__chev" />
        </button>
      </h2>
      <div id={bodyId} className="lab-fold__body" hidden={!open}>{children}</div>
    </section>
  );
}
