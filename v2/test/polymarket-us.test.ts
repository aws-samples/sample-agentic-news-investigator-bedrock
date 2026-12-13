// SPDX-License-Identifier: MIT-0
import { describe, it, expect, afterEach } from "vitest";
import {
  benchPolymarketVenue,
  interleaveHits,
  polymarketUsFee,
  searchUsCatalog,
  toUsMarket,
  usMarketOpenAt,
  usQuoteFromHistory,
  withPolymarketUsFee,
  US_HISTORY_SOURCE,
  type UsMarket,
} from "../src/quotes/polymarket-us.js";
import { resolveAsOf } from "../src/quotes/asof.js";
import { SimBook } from "../src/bench/book.js";
import type { Quote } from "../src/types.js";

const at = (iso: string): number => Date.parse(iso);

const FED: UsMarket = {
  slug: "rdc-usfed-fomc-2026-12-09-hike25",
  question: "Fed Decision in December",
  title: "25 bps Increase",
  category: "macro",
  startDate: "2026-09-22T18:11:07Z",
  endDate: "2026-12-24T04:00:00Z",
};
// Scheduled for Nov 13, resolved early on Nov 12: a closed market's endDate is when it closed.
const HUANG: UsMarket = {
  slug: "apdc-jenhua-nvda-ceo-2026-11-13",
  question: "Jensen Huang Announced Out as NVIDIA CEO?",
  title: "By November 13, 2026",
  startDate: "2026-11-11T02:00:00Z",
  endDate: "2026-11-12T14:26:03Z",
  closed: true,
};
const BTC: UsMarket = {
  slug: "cpc-btc-above-day-2026-11-14-66000",
  question: "BTC Price at 5:00PM ET on Sat, Nov 14",
  title: "$66,000 or above",
  startDate: "2026-11-13T21:00:09Z",
  endDate: "2026-11-15T03:00:00Z",
  closed: true,
  windowEnd: "2026-11-14T22:00:00Z",
};

afterEach(() => {
  delete process.env.V2_BENCH_POLYMARKET;
});

describe("benchPolymarketVenue", () => {
  it("is off unless set to us or intl", () => {
    expect(benchPolymarketVenue()).toBeNull();
    process.env.V2_BENCH_POLYMARKET = "US";
    expect(benchPolymarketVenue()).toBe("us");
    process.env.V2_BENCH_POLYMARKET = "intl";
    expect(benchPolymarketVenue()).toBe("intl");
    process.env.V2_BENCH_POLYMARKET = "all";
    expect(benchPolymarketVenue()).toBe("all");
    process.env.V2_BENCH_POLYMARKET = "yes";
    expect(benchPolymarketVenue()).toBeNull();
  });
});

describe("interleaveHits", () => {
  const h = (symbol: string, venue: string) => ({ symbol, venue, question: symbol });
  it("takes one from each venue in turn, drops repeats, and stops at the limit", () => {
    const us = [h("u1:YES", "polymarket-us"), h("u2:YES", "polymarket-us"), h("u3:YES", "polymarket-us")];
    const intl = [h("i1:YES", "polymarket")];
    const kalshi = [h("K1:YES", "kalshi"), h("u1:YES", "kalshi")];
    expect(interleaveHits([us, intl, kalshi], 10).map((x) => x.symbol)).toEqual(["u1:YES", "i1:YES", "K1:YES", "u2:YES", "u3:YES"]);
    expect(interleaveHits([us, intl, kalshi], 2).map((x) => x.symbol)).toEqual(["u1:YES", "i1:YES"]);
    expect(interleaveHits([[], []], 5)).toEqual([]);
  });
});

describe("usMarketOpenAt", () => {
  it("is false before the market was listed", () => {
    expect(usMarketOpenAt(FED, at("2026-09-22T18:00:00Z"))).toBe(false);
    expect(usMarketOpenAt(FED, at("2026-11-04T14:27:00Z"))).toBe(true);
  });
  it("an open market's scheduled end date does not close it", () => {
    expect(usMarketOpenAt({ ...FED, endDate: "2026-11-01T00:00:00Z" }, at("2026-11-04T00:00:00Z"))).toBe(true);
  });
  it("a closed market stops at the moment it closed, not its scheduled date", () => {
    expect(usMarketOpenAt(HUANG, at("2026-11-12T08:45:00Z"))).toBe(true);
    expect(usMarketOpenAt(HUANG, at("2026-11-12T14:26:03Z"))).toBe(false);
  });
  it("a price market stops at its settlement instant, before the market is marked closed", () => {
    expect(usMarketOpenAt(BTC, at("2026-11-14T21:59:00Z"))).toBe(true);
    expect(usMarketOpenAt(BTC, at("2026-11-14T22:00:00Z"))).toBe(false);
  });
  it("needs a listing time", () => {
    expect(usMarketOpenAt({ slug: "x", question: "x" }, at("2026-11-14T00:00:00Z"))).toBe(false);
  });
});

describe("toUsMarket", () => {
  it("keeps the fields the bench needs and the settlement instant", () => {
    const m = toUsMarket({
      slug: "cpc-btc-above-day-2026-11-14-66000",
      question: "BTC Price",
      title: "$66,000 or above",
      closed: true,
      startDate: "2026-11-13T21:00:09Z",
      endDate: "2026-11-15T03:00:00Z",
      assetPriceTerms: { windowEnd: "2026-11-14T22:00:00Z" },
      description: "long text that is dropped",
    });
    expect(m).toEqual({
      slug: "cpc-btc-above-day-2026-11-14-66000",
      question: "BTC Price",
      title: "$66,000 or above",
      startDate: "2026-11-13T21:00:09Z",
      endDate: "2026-11-15T03:00:00Z",
      closed: true,
      windowEnd: "2026-11-14T22:00:00Z",
    });
    expect(toUsMarket({ question: "no slug" })).toBeNull();
  });
});

describe("searchUsCatalog", () => {
  const catalog = [FED, HUANG, BTC, { ...FED, slug: "rdc-usfed-fomc-2026-12-09-nochng", title: "No Change" }];
  it("returns open markets as of the event, best match first, without prices", () => {
    const hits = searchUsCatalog(catalog, "Fed December hike", at("2026-11-04T14:27:00Z"));
    expect(hits[0]).toEqual({
      symbol: "rdc-usfed-fomc-2026-12-09-hike25:YES",
      venue: "polymarket-us",
      question: "Fed Decision in December — 25 bps Increase",
      close_time: "2026-12-24T04:00:00Z",
    });
    expect(hits.map((h) => h.symbol)).toContain("rdc-usfed-fomc-2026-12-09-nochng:YES");
    expect(hits.every((h) => h.yes_price === undefined)).toBe(true);
  });
  it("hides a market that was not yet listed or had already closed", () => {
    expect(searchUsCatalog(catalog, "jensen huang nvidia", at("2026-11-10T00:00:00Z"))).toEqual([]);
    expect(searchUsCatalog(catalog, "jensen huang nvidia", at("2026-11-12T09:00:00Z"))).toHaveLength(1);
    expect(searchUsCatalog(catalog, "jensen huang nvidia", at("2026-11-13T00:00:00Z"))).toEqual([]);
  });
  it("caps the outcomes of one question so a strike ladder cannot fill the page", () => {
    const ladder = Array.from({ length: 30 }, (_, i) => ({ ...BTC, slug: `cpc-btc-above-day-2026-11-14-${60000 + i * 250}`, title: `$${60000 + i * 250} or above` }));
    const hits = searchUsCatalog([...ladder, FED], "btc price", at("2026-11-14T12:00:00Z"), 8, 4);
    expect(hits).toHaveLength(4);
  });
  it("matches whole words or their beginnings, and a coin by its ticker", () => {
    const miranda: UsMarket = { ...FED, slug: "tac-cma-fvoty-2026-11-18-mirlam", question: "CMA Winner: Female Vocalist of the Year", title: "Miranda Lambert" };
    expect(searchUsCatalog([miranda], "iran", at("2026-11-04T14:27:00Z"))).toEqual([]);
    expect(searchUsCatalog([FED], "federal", at("2026-11-04T14:27:00Z"))).toEqual([]);
    expect(searchUsCatalog([FED], "fed", at("2026-11-04T14:27:00Z"))).toHaveLength(1);
    expect(searchUsCatalog([BTC], "bitcoin", at("2026-11-14T12:00:00Z"))).toHaveLength(1);
  });
  it("returns nothing for an empty query", () => {
    expect(searchUsCatalog(catalog, " ? ", at("2026-11-04T14:27:00Z"))).toEqual([]);
  });
});

describe("usQuoteFromHistory", () => {
  const t = Math.floor(at("2026-11-04T14:27:00Z") / 1000);
  const history = [
    { timestamp: t - 120, longPrice: 0.79, shortPrice: 0.22 },
    { timestamp: t - 5, longPrice: 0.8, shortPrice: 0.21 },
    { timestamp: t + 60, longPrice: 0.9, shortPrice: 0.11 }, // the future: never used
  ];
  it("takes the last observation at or before the moment: Yes ask = longPrice, Yes bid = 1 - shortPrice", () => {
    const r = usQuoteFromHistory("x:YES", true, history, t * 1000);
    expect(r?.ok).toBe(true);
    if (!r?.ok) return;
    expect(r.quote).toMatchObject({ bid: 0.79, ask: 0.8, price: 0.795, source: US_HISTORY_SOURCE, asOfMs: (t - 5) * 1000 });
    expect(r.meta.ageSecs).toBe(5);
  });
  it("the No side is the complement: ask = shortPrice, bid = 1 - longPrice", () => {
    const r = usQuoteFromHistory("x:NO", false, history, t * 1000);
    if (!r?.ok) throw new Error("expected a quote");
    expect(r.quote).toMatchObject({ bid: 0.2, ask: 0.21 });
  });
  it("is null when the last observation is more than five minutes old or there is none", () => {
    expect(usQuoteFromHistory("x:YES", true, history.slice(0, 2), (t + 30) * 1000 + 300_000)).toBeNull();
    expect(usQuoteFromHistory("x:YES", true, [], t * 1000)).toBeNull();
  });
  it("is null for a one-sided or settled book", () => {
    expect(usQuoteFromHistory("x:YES", true, [{ timestamp: t, longPrice: 1, shortPrice: 0 }], t * 1000)).toBeNull();
  });
});

describe("Polymarket US fee", () => {
  it("matches the published schedule: 100 contracts at $0.65 cost $1.58 at 0.0695", () => {
    expect(polymarketUsFee(100, 0.65, 0.0695)).toBeCloseTo(1.581, 3);
    expect(polymarketUsFee(100, 0.5, 0.0695)).toBeCloseTo(1.7375, 4);
    expect(polymarketUsFee(100, 1, 0.0695)).toBe(0);
  });
  const q = (source: string): Quote => ({ symbol: "x:YES", kind: "prediction", price: 0.645, bid: 0.64, ask: 0.65, asOfMs: 0, source });
  it("is folded into the fill price of a US quote: buys pay more, sells net less", () => {
    const buy = withPolymarketUsFee({ fillPrice: 0.65, slippageBps: 0 }, q(US_HISTORY_SOURCE), "buy", 0.0695);
    expect(buy?.fillPrice).toBeCloseTo(0.65 + 0.0695 * 0.65 * 0.35, 8);
    const sell = withPolymarketUsFee({ fillPrice: 0.64, slippageBps: 0 }, q(US_HISTORY_SOURCE), "sell", 0.0695);
    expect(sell?.fillPrice).toBeCloseTo(0.64 - 0.0695 * 0.64 * 0.36, 8);
  });
  it("leaves every other source and an empty book alone", () => {
    const calc = { fillPrice: 0.65, slippageBps: 12 };
    expect(withPolymarketUsFee(calc, q("polymarket-history"), "buy")).toBe(calc);
    expect(withPolymarketUsFee(calc, q("kalshi-history"), "buy")).toBe(calc);
    expect(withPolymarketUsFee(null, q(US_HISTORY_SOURCE), "buy")).toBeNull();
  });
  it("the sim book charges it on a US fill and not on an international one", () => {
    const T0 = at("2026-11-04T14:27:00Z");
    const buy = { action: "buy" as const, symbol: "x:YES", notional_usd: 6500, confidence: 0.6, rationale: "t", evidence: [] };
    const us = new SimBook({ cash: 100_000, nowMs: T0 }).apply(buy, { ...q(US_HISTORY_SOURCE), asOfMs: T0 }, "d1");
    const intl = new SimBook({ cash: 100_000, nowMs: T0 }).apply(buy, { ...q("polymarket-history"), asOfMs: T0 }, "d1");
    if (us.status !== "filled" || intl.status !== "filled") throw new Error("expected fills");
    expect(intl.fill.fillPrice).toBe(0.65);
    expect(us.fill.fillPrice).toBeGreaterThan(0.65);
    expect(us.fill.qty).toBeLessThan(intl.fill.qty);
  });
});

describe("resolveAsOf under V2_BENCH_POLYMARKET=us", () => {
  it("never prices a Polymarket slug from the tape (those rows are the international venue)", async () => {
    process.env.V2_BENCH_POLYMARKET = "us";
    process.env.V2_PMUS_CATALOG = "/nonexistent/catalog.json";
    const asOf = at("2026-11-04T14:27:00Z");
    let tapeAsked = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    try {
      const r = await resolveAsOf("some-international-only-slug:YES", "prediction", asOf, {
        nowMs: asOf + 86_400_000,
        tape: async () => {
          tapeAsked = true;
          return null;
        },
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/Polymarket US/);
      expect(tapeAsked).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      delete process.env.V2_PMUS_CATALOG;
    }
  });
});
