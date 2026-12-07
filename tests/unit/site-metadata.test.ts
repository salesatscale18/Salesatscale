import { readFileSync } from "node:fs";
import { join } from "node:path";
// Transitive dependency (via mammoth); used here only to check the SVG is well-formed XML.
import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, it } from "vitest";
import { metadata as rootMetadata } from "@/app/layout";
import { metadata as homeMetadata } from "@/app/page";

const TITLE = "Sales at Scale — Your AI sales agent";
const DESCRIPTION =
  "An AI sales agent that answers your leads on WhatsApp, chat and calls, recommends the right products, sends quotes and takes orders, using your own knowledge, prices and playbook.";
const app = (f: string) => readFileSync(join(process.cwd(), "app", f));

describe("root metadata", () => {
  it("has the platform title, description and name", () => {
    expect(rootMetadata.title).toBe(TITLE);
    expect(rootMetadata.description).toBe(DESCRIPTION);
    expect(rootMetadata.applicationName).toBe("Sales at Scale");
  });

  it("keeps the share preview off the layout, so buyer pages do not inherit it", () => {
    expect(rootMetadata.openGraph).toBeUndefined();
    expect(rootMetadata.twitter).toBeUndefined();
    expect(homeMetadata.openGraph).toEqual({ title: TITLE, description: DESCRIPTION });
    expect(homeMetadata.twitter).toEqual({ title: TITLE, description: DESCRIPTION });
  });
});

describe("app icons", () => {
  it("icon.svg is a well-formed square SVG", () => {
    const errors: string[] = [];
    const doc = new DOMParser({ errorHandler: (_level: string, msg: string) => void errors.push(msg) }).parseFromString(app("icon.svg").toString("utf8"), "image/svg+xml");
    expect(errors).toEqual([]);
    expect(doc.documentElement?.nodeName).toBe("svg");
    expect(doc.documentElement?.getAttribute("viewBox")).toBe("0 0 64 64");
  });

  it("apple-icon.png is a 180×180 PNG", () => {
    const png = app("apple-icon.png");
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([180, 180]);
  });

  it("favicon.ico holds a 32px and a 16px PNG frame", () => {
    const ico = app("favicon.ico");
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 2]);
    const frames = [0, 1].map((i) => {
      const e = 6 + 16 * i;
      const size = ico.readUInt32LE(e + 8), offset = ico.readUInt32LE(e + 12);
      const png = ico.subarray(offset, offset + size);
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(png.readUInt32BE(16)).toBe(ico[e]);
      return ico[e];
    });
    expect(frames).toEqual([32, 16]);
  });
});
