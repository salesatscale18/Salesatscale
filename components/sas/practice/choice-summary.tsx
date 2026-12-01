"use client";
import { useEffect, useRef, useState } from "react";

export type ChoiceSummaryWords = { autopilot: string; none: string; picked: string };
export type ChoiceSummaryValues = { customer: string; objections: string; difficulty: string };

/**
 * The start form's current choices for the summary line (app/app/[account]/practice/start-view.tsx), read from the
 * form's inputs as the server's parseRecipeChoice reads them: Customer and Difficulty "Autopilot" or the checked
 * option's text; Objections "None" (wins over ticks), the ticked objection's name, "{n} picked", else "Autopilot".
 * An input may name itself for the line with `data-summary`. Plain DOM code with no imports or outer names, so the
 * screenshot script can run this very function in a static page.
 */
export function readChoiceSummary(form: HTMLFormElement, words: ChoiceSummaryWords): ChoiceSummaryValues {
  const text = (input: HTMLInputElement | null | undefined) => {
    if (!input) return null;
    if (input.dataset.summary) return input.dataset.summary;
    const label = input.closest("label");
    const own = label ? label.querySelector(".sas-pchoice__text") : null;
    return ((own || label)?.textContent || "").trim() || null;
  };
  const checked = (name: string) => form.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`);
  const pick = (name: string) => {
    const c = checked(name);
    return !c || c.value === "auto" ? words.autopilot : text(c) || words.autopilot;
  };
  const ticks = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="objection"]:checked'));
  const mode = checked("objections");
  const objections = mode && mode.value === "none" ? words.none
    : ticks.length === 1 ? text(ticks[0]) || words.autopilot
      : ticks.length > 1 ? words.picked.replace("{n}", String(ticks.length))
        : words.autopilot;
  return { customer: pick("profile"), objections, difficulty: pick("difficulty") };
}

/**
 * The quiet summary line under the character cards: "Customer … · Objections … · Difficulty …". Server-rendered with
 * the defaults (all Autopilot), so it reads right without JS; with JS it follows every change in the form (the
 * Customise panel's choices) without a reload.
 */
export function ChoiceSummary({ labels, words, initial }: { labels: ChoiceSummaryValues; words: ChoiceSummaryWords; initial: ChoiceSummaryValues }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [v, setV] = useState(initial);
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const update = () => setV(readChoiceSummary(form, words));
    update();
    form.addEventListener("change", update);
    form.addEventListener("reset", update);
    return () => {
      form.removeEventListener("change", update);
      form.removeEventListener("reset", update);
    };
  }, [words]);
  const part = (key: keyof ChoiceSummaryValues) => (
    <span className="sas-psum__part">{labels[key]} <strong data-practice-summary={key}>{v[key]}</strong></span>
  );
  return (
    <p ref={ref} className="sas-psum__line" data-practice-summary-line="">
      {part("customer")}
      <span className="sas-psum__dot" aria-hidden="true">·</span>
      {part("objections")}
      <span className="sas-psum__dot" aria-hidden="true">·</span>
      {part("difficulty")}
    </p>
  );
}
