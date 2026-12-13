// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import {
  segmentsFromConverse, dateFromUrl, latestDateFromHtml, filterSegments, renderDated, fetchable, pageDate,
} from "../src/bench/dated-search.js";

const cite = (...urls: string[]) => ({ citationsContent: { citations: urls.map((url) => ({ location: { web: { url } } })) } });
const cutoff = Date.parse("2026-11-10T15:00:00Z");

describe("segmentsFromConverse", () => {
  it("attaches the citation blocks that follow a text block to it, and skips the model's own search traffic", () => {
    const out: any = { output: { message: { content: [
      { toolUse: { input: { query: "q" } } },
      { toolResult: { content: [{ text: "[HIDDEN]" }] } },
      { text: "Fact one" }, cite("https://a.com/1"), cite("https://b.com/2"),
      { text: "." },
      { text: "Fact two, uncited" },
      { text: "Fact three", ...cite("https://c.com/3") },
    ] } } };
    expect(segmentsFromConverse(out)).toEqual([
      { text: "Fact one", urls: ["https://a.com/1", "https://b.com/2"] },
      { text: "Fact two, uncited", urls: [] },
      { text: "Fact three", urls: ["https://c.com/3"] },
    ]);
  });
});

describe("page dates", () => {
  it("reads a calendar date from the URL as the end of that day", () => {
    expect(dateFromUrl("https://x.com/news/2026/11/09/fed-speech")).toBe(Date.UTC(2026, 10, 9, 23, 59, 59));
    expect(dateFromUrl("https://x.com/fed-2026-11-09-speech.html")).toBe(Date.UTC(2026, 10, 9, 23, 59, 59));
    expect(dateFromUrl("https://www.federalreserve.gov/newsevents/pressreleases/monetary20261028a.htm")).toBe(Date.UTC(2026, 9, 28, 23, 59, 59));
    expect(dateFromUrl("https://x.com/articles/anthropic-ipo-154645234.html")).toBeNull();
    expect(dateFromUrl("https://2026-11-09.example.com/a")).toBeNull();
  });
  it("takes the LATEST of published and modified, from meta tags, JSON-LD and <time>", () => {
    const html = `<meta property="article:published_time" content="2026-11-05T10:00:00Z">
      <meta content="2026-11-12T08:00:00Z" property="article:modified_time">
      <script type="application/ld+json">{"datePublished":"2026-11-05T10:00:00Z"}</script>
      <time datetime="2026-11-06">Nov 6</time>`;
    expect(latestDateFromHtml(html)).toBe(Date.parse("2026-11-12T08:00:00Z"));
    expect(latestDateFromHtml("<p>no dates here</p>")).toBeNull();
    expect(latestDateFromHtml('<meta name="date" content="2999-01-01">')).toBeNull();
  });
  it("only fetches public https pages", () => {
    expect(fetchable("https://finance.yahoo.com/a")).toBe(true);
    for (const u of ["http://a.com", "https://localhost/x", "https://10.0.0.1/x", "https://box.internal/x", "https://[::1]/x", "nope"]) {
      expect(fetchable(u)).toBe(false);
    }
  });
  it("combines the page's metadata with the URL date and survives a failed fetch", async () => {
    const ok = (async () => new Response('<meta property="article:modified_time" content="2026-11-15T00:00:00Z">')) as unknown as typeof fetch;
    expect(await pageDate("https://t1.example.com/2026/11/09/a", ok)).toBe(Date.parse("2026-11-15T00:00:00Z"));
    const boom = (async () => { throw new Error("timeout"); }) as unknown as typeof fetch;
    expect(await pageDate("https://t2.example.com/2026/11/09/b", boom)).toBe(Date.UTC(2026, 10, 9, 23, 59, 59));
    expect(await pageDate("https://t3.example.com/undated", boom)).toBeNull();
  });
});

describe("filterSegments", () => {
  const before = Date.parse("2026-11-08T00:00:00Z");
  const after = Date.parse("2026-11-19T00:00:00Z");
  const dateOf = new Map<string, number | null>([["old", before], ["new", after], ["undated", null]]);
  const segs = [
    { text: "kept", urls: ["old"] },
    { text: "later page", urls: ["new"] },
    { text: "mixed sources", urls: ["old", "new"] },
    { text: "undated page", urls: ["undated"] },
    { text: "no citation", urls: [] },
    { text: ".", urls: [] },
  ];
  it("keeps only cited statements whose every source predates the cutoff", () => {
    const f = filterSegments(segs, dateOf, cutoff);
    expect(f.kept.map((s) => s.text)).toEqual(["kept"]);
    expect(f.dropped).toEqual({ uncited: 1, undated: 1, after: 2 });
  });
  it("treats a page dated exactly at the cutoff as too late", () => {
    expect(filterSegments([{ text: "x", urls: ["at"] }], new Map([["at", cutoff]]), cutoff).kept).toEqual([]);
  });
  it("tells the agent what was withheld and dates what it shows", () => {
    const text = renderDated(filterSegments(segs, dateOf, cutoff), "q", cutoff, dateOf);
    expect(text).toMatch(/^DATE-FILTERED WEB SEARCH for "q"/);
    expect(text).toContain("4 statement(s) withheld (2 from later pages, 1 from undated or unreadable pages, 1 uncited)");
    expect(text).toContain("- kept [old (2026-11-08)]");
    expect(text).not.toContain("- later page");
    expect(text).not.toContain("mixed sources");
    expect(renderDated(filterSegments([segs[1]], dateOf, cutoff), "q", cutoff, dateOf)).toMatch(/Nothing passed the date filter/);
  });
});
