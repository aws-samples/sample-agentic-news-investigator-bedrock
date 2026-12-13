// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import { searchTerms, rankArchive, renderArchive, archiveSearcher } from "../src/bench/archive-search.js";
import type { NewsItem } from "../src/types.js";

const item = (id: string, at: string, headline: string, summary = ""): NewsItem => ({
  id, source_family: "rss", source_id: "s", published_at: at, ingested_at: at, headline, summary, url: "u", tickers_hint: [],
});

const items = [
  item("a", "2026-11-10T10:00:00Z", "Fed's Waller floats a 50-point rate hike", "Markets reprice December."),
  item("b", "2026-11-12T10:00:00Z", "US October CPI 3.4% vs 3.2% expected", "Core at 3.6%; Fed pricing moves."),
  item("c", "2026-11-15T10:00:00Z", "Fed minutes: October hold was a close call", "Several officials favoured a hike."),
  item("d", "2026-11-18T10:00:00Z", "Fed hikes 50 points in December", "The future: must never be returned for an earlier event."),
  item("e", "2026-09-01T10:00:00Z", "Fed holds rates in September", "Old news."),
];
const asOf = Date.parse("2026-11-16T00:00:00Z");

describe("searchTerms", () => {
  it("drops stop words and punctuation, keeps numbers and tickers", () => {
    expect(searchTerms("What is the latest Fed rate hike probability for December?")).toEqual(["fed", "rate", "hike", "probability", "december"]);
    expect(searchTerms("CPI 3.4% vs. $CL=F")).toEqual(["cpi", "3.4%", "vs", "cl"]);
  });
});

describe("rankArchive", () => {
  it("never returns anything published at or after the as-of moment", () => {
    const hits = rankArchive(items, "Fed hike December", asOf);
    expect(hits.map((h) => h.item.id)).not.toContain("d");
    expect(rankArchive(items, "Fed hike", Date.parse("2026-11-10T10:00:00Z")).map((h) => h.item.id)).toEqual([]);
  });
  it("ranks headline matches above summary matches, then newer first", () => {
    expect(rankArchive(items, "Fed hike", asOf).map((h) => h.item.id)).toEqual(["a", "c", "b"]);
  });
  it("respects the lookback and can exclude the event itself", () => {
    expect(rankArchive(items, "Fed holds September", asOf).map((h) => h.item.id)).not.toContain("e");
    expect(rankArchive(items, "Fed holds September", asOf, { lookbackDays: 120 }).map((h) => h.item.id)).toContain("e");
    expect(rankArchive(items, "Fed hike", asOf, { excludeId: "a" }).map((h) => h.item.id)).toEqual(["c", "b"]);
  });
  it("needs at least half the terms, so one common word is not a match", () => {
    expect(rankArchive(items, "Bank of Japan yen intervention Fed", asOf)).toEqual([]);
  });
});

describe("renderArchive", () => {
  it("says what it is and where it stops", async () => {
    const text = renderArchive(rankArchive(items, "Fed hike", asOf), "Fed hike", asOf);
    expect(text).toMatch(/^ARCHIVE SEARCH \(not the live web\)/);
    expect(text).toContain("before 2026-11-16T00:00:00.000Z");
    expect(text).toContain("- 2026-11-10T10:00:00Z [rss] Fed's Waller floats a 50-point rate hike — Markets reprice December.");
    expect(text).not.toContain("Fed hikes 50 points in December");
    expect(renderArchive([], "x", asOf)).toMatch(/No matching items/);
    expect(await archiveSearcher(items)("Fed hike", asOf, "a")).not.toContain("Waller");
  });
});
