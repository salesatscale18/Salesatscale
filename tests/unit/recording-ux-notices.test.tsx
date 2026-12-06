/**
 * Call recordings, UX review (6 Dec 2026): AMR / 3GP get no player on the
 * source page (browsers cannot play them), the several-recordings cap is an
 * inline alert above the list, and the files that can't be added are counted
 * in one line above the button.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { playsInBrowser } from "@/lib/sources/recording-types";
import { BatchCapAlert, BatchFlaggedLine } from "@/app/app/[account]/setup/sources/batch-notices";

describe("which recordings play in the browser", () => {
  it.each([
    ["audio/amr", "call.amr"], ["audio/amr-wb", "call.awb"], ["audio/3gpp", "call.3ga"], ["video/3gpp", "call.3gp"],
    ["audio/AMR; codecs=samr", "call.bin"], ["", "Call.AMR"], [null, "call.3gp"], ["application/octet-stream", "call.3ga"],
  ])("%s · %s: no player", (type, name) => {
    expect(playsInBrowser(type, name)).toBe(false);
  });

  it.each([
    ["audio/mpeg", "call.mp3"], ["audio/mp4", "call.m4a"], ["audio/wav", "call.wav"], ["video/mp4", "call.mp4"], ["audio/ogg", "call.ogg"], [null, null],
  ])("%s · %s: the player as before", (type, name) => {
    expect(playsInBrowser(type, name)).toBe(true);
  });
});

describe("the several-recordings notices", () => {
  it("the cap: an inline warning alert while files were left out, nothing otherwise", () => {
    const html = renderToStaticMarkup(<BatchCapAlert dropped={3} />);
    expect(html).toMatch(/^<div class="sas-alert sas-alert--warning" role="status" data-batch-capped="">/);
    expect(html).toContain("Up to 20 recordings at once. Only the first 20 are listed.");
    expect(renderToStaticMarkup(<BatchCapAlert dropped={0} />)).toBe("");
  });

  it("the files that can't be added: one line, singular for one, nothing when all are valid", () => {
    expect(renderToStaticMarkup(<BatchFlaggedLine flagged={2} />)).toContain("2 files can&#x27;t be added");
    expect(renderToStaticMarkup(<BatchFlaggedLine flagged={1} />)).toContain("1 file can&#x27;t be added");
    expect(renderToStaticMarkup(<BatchFlaggedLine flagged={0} />)).toBe("");
  });
});
