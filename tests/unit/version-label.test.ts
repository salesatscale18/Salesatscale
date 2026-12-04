import { describe, expect, it } from "vitest";
import { cleanVersionName, foldVersions, versionLabel, versionLiveSince, versionOptionLabel, versionSavedAt, VERSION_NAME_MAX } from "@/lib/agent/version-label";
import { formatDayMonthIn } from "@/lib/format";

describe("folding after five", () => {
  it("shows the five newest, and the live one even when it is older", () => {
    const rows = (live: number) => Array.from({ length: 8 }, (_, i) => ({ version: 8 - i, status: i === 0 ? "draft" : 8 - i === live ? "live" : "retired" }));
    const a = foldVersions(rows(6));
    expect(a.first.map((r) => r.version)).toEqual([8, 7, 6, 5, 4]);
    expect(a.rest.map((r) => r.version)).toEqual([3, 2, 1]);
    const b = foldVersions(rows(2));
    expect(b.first.map((r) => r.version)).toEqual([8, 7, 6, 5, 4, 2]);
    expect(b.rest.map((r) => r.version)).toEqual([3, 1]);
  });
});

const day = (d: Date) => formatDayMonthIn(d, "Asia/Jerusalem");
const at = new Date("2026-12-04T10:00:00Z");
const v = (over: Partial<{ version: number; status: "draft" | "testing" | "live" | "retired"; changeNote: string | null; updatedAt: Date; publishedAt: Date | null }> = {}) => ({
  version: 6, status: "retired" as const, changeNote: "Value-first pricing", updatedAt: at, publishedAt: null, ...over,
});

describe("version labels (owner, 4 Dec)", () => {
  it("v6 · name · save date; without a name v6 · date; the draft says Draft", () => {
    expect(versionLabel(v(), day)).toBe("v6 · Value-first pricing · 4 Dec");
    expect(versionLabel(v({ changeNote: null }), day)).toBe("v6 · 4 Dec");
    expect(versionLabel(v({ changeNote: "   " }), day)).toBe("v6 · 4 Dec");
    expect(versionLabel(v({ status: "draft", version: 7, changeNote: null }), day)).toBe("v7 · Draft");
  });

  it("picker labels end with the state, never Retired", () => {
    // "Saved" only where the word is needed (Compare, History).
    expect(versionOptionLabel(v(), day)).toBe("v6 · Value-first pricing · 4 Dec");
    expect(versionOptionLabel(v(), day, "en", { saved: true })).toBe("v6 · Value-first pricing · 4 Dec · Saved");
    expect(versionOptionLabel(v({ status: "live" }), day)).toBe("v6 · Value-first pricing · 4 Dec · Live");
    expect(versionOptionLabel(v({ status: "draft", changeNote: null }), day)).toBe("v6 · Draft");
  });

  it("save date and live since", () => {
    expect(versionSavedAt(v())).toBe(at);
    expect(versionSavedAt(v({ status: "draft" }))).toBeNull();
    const live = new Date("2026-12-05T08:00:00Z");
    expect(versionLiveSince(v({ status: "live", publishedAt: live }))).toBe(live);
    expect(versionLiveSince(v({ publishedAt: live }))).toBeNull();
  });

  it("names are trimmed, spaces collapsed, cut to 40 characters; empty is none", () => {
    expect(VERSION_NAME_MAX).toBe(40);
    expect(cleanVersionName("  Short   answers ")).toBe("Short answers");
    expect(cleanVersionName("a".repeat(50))).toBe("a".repeat(40));
    expect(cleanVersionName("")).toBeNull();
    expect(cleanVersionName(null)).toBeNull();
  });
});
