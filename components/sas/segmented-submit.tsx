"use client";

import { useState, type KeyboardEvent } from "react";

export type SegmentedOption = { value: string; label: string };

/**
 * The option the arrow keys move the focus to (pure): Right / Down the next, Left / Up the previous (Right and Left
 * swap under RTL, as the options are laid out), wrapping round; Home / End the first / last. Null: not a moving key.
 */
export function segmentedTarget(key: string, from: number, count: number, rtl: boolean): number | null {
  if (count <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  const step = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : key === "ArrowRight" ? (rtl ? -1 : 1) : key === "ArrowLeft" ? (rtl ? 1 : -1) : 0;
  if (!step) return null;
  return (from + step + count) % count;
}

/**
 * A segmented choice that submits its form (a server action), for a two- or three-way choice saved at once (the
 * Speakers panel on a call's page). One group for the keyboard and screen readers: role="radiogroup" with its label,
 * each option role="radio" with aria-checked; a single tab stop (the checked option, or the first), the arrow keys
 * (Home / End) move the focus round the options, and Space or Enter chooses the focused one, which submits. The arrows
 * only move the focus, so passing over an option never saves it. Each option is a real submit button (`name` =
 * its value), so the choice works before the page's script loads. Styles: .sas-seg (sas.css; light, dark and RTL).
 */
export function SegmentedSubmit({ name, label, value, options }: {
  name: string; label: string; value: string | null | undefined; options: readonly SegmentedOption[];
}) {
  const checked = options.findIndex((o) => o.value === value);
  const [focus, setFocus] = useState(checked >= 0 ? checked : 0);
  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    const radios = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const from = radios.indexOf(e.target as HTMLButtonElement);
    const next = segmentedTarget(e.key, from < 0 ? focus : from, radios.length, getComputedStyle(e.currentTarget).direction === "rtl");
    if (next === null) return;
    e.preventDefault();
    setFocus(next);
    radios[next].focus();
  };
  return (
    <span className="sas-seg sas-seg--inline" role="radiogroup" aria-label={label} onKeyDown={onKeyDown} data-segmented={name}>
      {options.map((o, i) => (
        <button
          key={o.value} type="submit" name={name} value={o.value} role="radio" aria-checked={i === checked}
          tabIndex={i === focus ? 0 : -1} className="sas-seg__opt" data-on={i === checked ? "" : undefined}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}
