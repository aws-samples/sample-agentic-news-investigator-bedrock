// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import { kalshiPayout, polymarketPayout, polymarketUsPayout } from "../src/quotes/prediction-settlement.js";
import { estimatedDepthUsd } from "../src/quotes/polymarket-us.js";
import { SimBook } from "../src/bench/book.js";

const at = (iso: string): number => Date.parse(iso);

describe("kalshiPayout", () => {
  const settled = { status: "finalized", result: "yes", close_time: "2026-10-29T15:13:19Z", settlement_ts: "2026-10-29T15:18:23.556691Z" };
  it("pays the side held once the settlement stamp has passed", () => {
    expect(kalshiPayout(settled, true, at("2026-10-29T15:18:24Z"))).toBe(1);
    expect(kalshiPayout(settled, false, at("2026-10-29T15:18:24Z"))).toBe(0);
  });
  it("is unknown before the settlement stamp, even after trading closed", () => {
    expect(kalshiPayout(settled, true, at("2026-10-29T15:15:00Z"))).toBeNull();
  });
  it("falls back to the close time when there is no settlement stamp, and needs a result", () => {
    expect(kalshiPayout({ status: "settled", result: "no", close_time: "2026-10-29T15:13:19Z" }, false, at("2026-10-29T16:00:00Z"))).toBe(1);
    expect(kalshiPayout({ status: "active", result: "", close_time: "2026-12-09T18:59:00Z" }, true, at("2026-12-10T00:00:00Z"))).toBeNull();
    expect(kalshiPayout(undefined, true, 0)).toBeNull();
  });
});

describe("polymarketPayout", () => {
  const m = { closed: true, closedTime: "2026-11-10 15:31:51.991953+00", outcomePrices: '["1", "0"]' };
  it("pays from outcomePrices once the market's close time has passed", () => {
    expect(polymarketPayout(m, true, at("2026-11-10T15:32:00Z"))).toBe(1);
    expect(polymarketPayout(m, false, at("2026-11-10T15:32:00Z"))).toBe(0);
    expect(polymarketPayout(m, true, at("2026-11-10T15:31:00Z"))).toBeNull();
  });
  it("a split resolution pays half; an open market pays nothing yet", () => {
    expect(polymarketPayout({ ...m, outcomePrices: '["0.5", "0.5"]' }, false, at("2026-11-11T00:00:00Z"))).toBe(0.5);
    expect(polymarketPayout({ closed: false, outcomePrices: '["0.9", "0.1"]' }, true, at("2026-11-11T00:00:00Z"))).toBeNull();
    expect(polymarketPayout({ ...m, outcomePrices: "not json" }, true, at("2026-11-11T00:00:00Z"))).toBeNull();
  });
});

describe("polymarketUsPayout", () => {
  const m = { closed: true, endDate: "2026-11-10T16:23:07Z" };
  it("pays the /settlement value once the market's close has passed", () => {
    expect(polymarketUsPayout(m, { slug: "x", settlement: 1 }, true, at("2026-11-10T16:23:07Z"))).toBe(1);
    expect(polymarketUsPayout(m, { slug: "x", settlement: 1 }, false, at("2026-11-10T17:00:00Z"))).toBe(0);
    expect(polymarketUsPayout(m, { slug: "x", settlement: 1 }, true, at("2026-11-10T16:00:00Z"))).toBeNull();
  });
  it("needs a closed market and a settlement body", () => {
    expect(polymarketUsPayout({ endDate: "2026-11-10T16:23:07Z" }, { settlement: 1 }, true, at("2026-11-11T00:00:00Z"))).toBeNull();
    expect(polymarketUsPayout(m, null, true, at("2026-11-11T00:00:00Z"))).toBeNull();
  });
});

describe("estimatedDepthUsd", () => {
  it("is a fraction of lifetime volume: 17,618 contracts at 13c leaves a few hundred dollars of book", () => {
    // With the 25% fill cap, one fill takes at most 5% of lifetime volume.
    expect(estimatedDepthUsd(17_618 * 0.13, 0.2)).toBeCloseTo(458.07, 2);
    expect(estimatedDepthUsd(-5, 0.2)).toBe(0);
  });
});

describe("SimBook.settle", () => {
  const T0 = at("2026-11-10T13:00:00Z");
  const buy = { action: "buy" as const, symbol: "x:YES", notional_usd: 1000, confidence: 0.6, rationale: "t", evidence: [] };
  const quote = { symbol: "x:YES", kind: "prediction" as const, price: 0.495, bid: 0.49, ask: 0.5, asOfMs: T0, source: "test" };
  it("closes the position at the payout, moves cash and realizes the difference to cost", () => {
    const book = new SimBook({ cash: 100_000, nowMs: T0 });
    book.apply(buy, quote, "d1");
    expect(book.settle("x:YES", 1)).toMatchObject({ qty: 2000, payout: 1, realizedPnl: 1000 });
    expect(book.positions).toEqual([]);
    expect(book.cash).toBe(101_000);
    expect(book.realizedPnl).toBe(1000);
    expect(book.fills).toHaveLength(1); // a payout is not a fill
    expect(book.settlements).toHaveLength(1);
  });
  it("a losing contract pays nothing; settling what is not held is a no-op", () => {
    const book = new SimBook({ cash: 100_000, nowMs: T0 });
    book.apply(buy, quote, "d1");
    expect(book.settle("x:YES", 0)?.realizedPnl).toBe(-1000);
    expect(book.cash).toBe(99_000);
    expect(book.settle("x:YES", 1)).toBeNull();
  });
});
