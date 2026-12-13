// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import { isUsListing, sessionClosed, usEquityClosedAt, usRegularSessionOpen } from "../src/session.js";
import { parseChartMeta } from "../src/quotes/yahoo.js";

const ms = (iso: string) => Date.parse(iso);

describe("usRegularSessionOpen", () => {
  it("is 09:30–16:00 New York, in winter and summer time", () => {
    // Winter (EST, UTC-5): Tue 2026-11-10.
    expect(usRegularSessionOpen(ms("2026-11-10T14:29:00Z"))).toBe(false);
    expect(usRegularSessionOpen(ms("2026-11-10T14:30:00Z"))).toBe(true);
    expect(usRegularSessionOpen(ms("2026-11-10T20:59:00Z"))).toBe(true);
    expect(usRegularSessionOpen(ms("2026-11-10T21:00:00Z"))).toBe(false);
    // Summer (EDT, UTC-4): Tue 2026-10-27.
    expect(usRegularSessionOpen(ms("2026-10-27T13:30:00Z"))).toBe(true);
    expect(usRegularSessionOpen(ms("2026-10-27T19:59:00Z"))).toBe(true);
    expect(usRegularSessionOpen(ms("2026-10-27T20:00:00Z"))).toBe(false);
  });
  it("is closed at the weekend", () => {
    expect(usRegularSessionOpen(ms("2026-11-07T16:00:00Z"))).toBe(false);
    expect(usRegularSessionOpen(ms("2026-11-08T16:00:00Z"))).toBe(false);
  });
});

describe("isUsListing / usEquityClosedAt", () => {
  it("separates US listings from suffixed listings, futures, pairs and indices", () => {
    for (const s of ["AAPL", "GEVO", "F", "BRK-B"]) expect(isUsListing(s)).toBe(true);
    for (const s of ["7203.T", "VOD.L", "CL=F", "EURUSD=X", "^GSPC", "BTC-USD"]) expect(isUsListing(s)).toBe(false);
  });
  it("only ever closes US equities", () => {
    const after = ms("2026-11-10T21:10:00Z");
    expect(usEquityClosedAt("GEVO", "equity", after)).toBe(true);
    expect(usEquityClosedAt("CL=F", "equity", after)).toBe(false);
    expect(usEquityClosedAt("7203.T", "equity", after)).toBe(false);
    expect(usEquityClosedAt("BTC", "crypto", after)).toBe(false);
    expect(usEquityClosedAt("GEVO", "equity", ms("2026-11-10T15:00:00Z"))).toBe(false);
  });
});

describe("sessionClosed", () => {
  const session = { startMs: ms("2026-11-10T14:30:00Z"), endMs: ms("2026-11-10T21:00:00Z") };
  const q = (asOf: string, s: typeof session | undefined = session, symbol = "GEVO", kind: any = "equity") => ({
    symbol,
    kind,
    asOfMs: ms(asOf),
    ...(s ? { session: s } : {}),
  });

  it("the incident: a 16:00 close print at 16:16 ET is closed, though only 16 minutes old", () => {
    expect(sessionClosed(q("2026-11-10T21:00:01Z"), ms("2026-11-10T21:16:00Z"))).toBe(true);
  });
  it("is open inside the venue's session", () => {
    expect(sessionClosed(q("2026-11-10T15:00:00Z"), ms("2026-11-10T15:00:30Z"))).toBe(false);
  });
  it("is closed before the open (the period has rolled to today, the print is yesterday's close)", () => {
    expect(sessionClosed(q("2026-11-09T21:00:01Z"), ms("2026-11-10T13:00:00Z"))).toBe(true);
  });
  it("does not trust a stale period: a print well after its end means a later session is trading", () => {
    expect(sessionClosed(q("2026-11-11T15:00:00Z"), ms("2026-11-11T15:00:20Z"))).toBe(false);
  });
  it("falls back to the New York clock for a US equity with no session", () => {
    expect(sessionClosed(q("2026-11-10T21:00:00Z", undefined), ms("2026-11-10T21:10:00Z"))).toBe(true);
    expect(sessionClosed(q("2026-11-10T15:00:00Z", undefined), ms("2026-11-10T15:01:00Z"))).toBe(false);
  });
  it("never closes futures, crypto or foreign listings without a session", () => {
    const after = ms("2026-11-10T21:10:00Z");
    expect(sessionClosed(q("2026-11-10T21:09:00Z", undefined, "CL=F"), after)).toBe(false);
    expect(sessionClosed(q("2026-11-10T21:09:00Z", undefined, "BTC", "crypto"), after)).toBe(false);
    expect(sessionClosed(q("2026-11-10T21:09:00Z", undefined, "7203.T"), after)).toBe(false);
  });
});

describe("parseChartMeta session", () => {
  const body = (instrumentType: string) => ({
    chart: {
      result: [
        {
          meta: {
            regularMarketPrice: 1.82,
            regularMarketTime: 1794430801,
            instrumentType,
            currentTradingPeriod: { regular: { start: 1794407400, end: 1794430800 } },
          },
        },
      ],
    },
  });
  it("carries the regular session for equities and ETFs", () => {
    expect(parseChartMeta(body("EQUITY"))?.session).toEqual({ startMs: 1794407400000, endMs: 1794430800000 });
    expect(parseChartMeta(body("ETF"))?.session).toEqual({ startMs: 1794407400000, endMs: 1794430800000 });
  });
  it("carries none for futures, currencies and crypto", () => {
    for (const t of ["FUTURE", "CURRENCY", "CRYPTOCURRENCY"]) expect(parseChartMeta(body(t))?.session).toBeUndefined();
  });
});
