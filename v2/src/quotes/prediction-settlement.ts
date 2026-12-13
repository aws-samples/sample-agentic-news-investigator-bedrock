// SPDX-License-Identifier: MIT-0
/**
 * Bench only: what a prediction contract paid, as of a moment (2026-11-23). The replay bench used
 * to carry a contract that resolved inside the window at the last price it had seen, so a run's
 * return could differ in sign from the same trades at their real payouts. bench/run.ts asks this
 * before every event and at the close and settles the position (SimBook.settle).
 *
 * A contract counts as paid only when the venue says it is finished AND the venue's own close or
 * settlement stamp is at or before the moment, so a result is never known early:
 *   Kalshi           status settled/finalized, result yes|no, settlement_ts (else close_time);
 *   Polymarket Intl  closed, closedTime, outcomePrices (the Yes payout; 0.5/0.5 pays half);
 *   Polymarket US    closed, endDate (a closed market's endDate is when it closed), /settlement.
 * Routing follows the quotes: V2_BENCH_POLYMARKET=us prices slugs only on the US venue, =all sends
 * a slug the US venue lists there and every other slug to the international one.
 */
import { splitSide } from "./prediction.js";
import { benchPolymarketVenue, usMarketFor } from "./polymarket-us.js";

const UA = { "user-agent": "fin-bench/0.1" };
const KB = "https://api.elections.kalshi.com/trade-api/v2";
const memo = new Map<string, Promise<any>>();
const getJson = (url: string): Promise<any> => {
  if (!memo.has(url))
    memo.set(
      url,
      fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    );
  return memo.get(url)!;
};

const stamp = (s: unknown): number => (typeof s === "string" && s ? Date.parse(s.replace(" ", "T").replace(/\+00$/, "Z")) : NaN);
const side = (yesPayout: number, yes: boolean): number => (yes ? yesPayout : 1 - yesPayout);

/** Pure: Kalshi market object -> payout for our side, or null when not settled by asOfMs. */
export function kalshiPayout(m: any, yes: boolean, asOfMs: number): number | null {
  const status = String(m?.status ?? "").toLowerCase();
  const result = String(m?.result ?? "").toLowerCase();
  if ((status !== "settled" && status !== "finalized") || (result !== "yes" && result !== "no")) return null;
  const at = Number.isFinite(stamp(m.settlement_ts)) ? stamp(m.settlement_ts) : stamp(m.close_time);
  if (!Number.isFinite(at) || at > asOfMs) return null;
  return side(result === "yes" ? 1 : 0, yes);
}

/** Pure: Polymarket International (gamma) market object -> payout for our side, or null. */
export function polymarketPayout(m: any, yes: boolean, asOfMs: number): number | null {
  if (!m || m.closed !== true) return null;
  const at = stamp(m.closedTime);
  if (!Number.isFinite(at) || at > asOfMs) return null;
  try {
    const p = Number((JSON.parse(m.outcomePrices) as string[])[0]);
    return Number.isFinite(p) && p >= 0 && p <= 1 ? side(p, yes) : null;
  } catch {
    return null;
  }
}

/** Pure: Polymarket US — the catalogue's closed flag and close time, and the /settlement body. */
export function polymarketUsPayout(m: { closed?: boolean; endDate?: string } | null, settlement: any, yes: boolean, asOfMs: number): number | null {
  if (!m?.closed) return null;
  const at = stamp(m.endDate);
  if (!Number.isFinite(at) || at > asOfMs) return null;
  const p = Number(settlement?.settlement);
  return settlement && Number.isFinite(p) && p >= 0 && p <= 1 ? side(p, yes) : null;
}

/** Payout per contract for <slug|TICKER>:YES|NO if it had resolved by asOfMs, else null. */
export async function settlementAsOf(symbol: string, asOfMs: number): Promise<number | null> {
  const s = splitSide(symbol);
  if (!s) return null;
  if (s.id === s.id.toUpperCase()) {
    const m = (await getJson(`${KB}/markets/${s.id}`))?.market ?? (await getJson(`${KB}/historical/markets/${s.id}`))?.market;
    return kalshiPayout(m, s.yes, asOfMs);
  }
  const venue = benchPolymarketVenue();
  const us = venue === "us" || venue === "all" ? await usMarketFor(s.id) : null;
  if (venue === "us" || us) {
    if (!us?.closed) return null;
    return polymarketUsPayout(us, await getJson(`https://gateway.polymarket.us/v1/markets/${encodeURIComponent(s.id)}/settlement`), s.yes, asOfMs);
  }
  const open: any[] = (await getJson(`https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(s.id)}`)) ?? [];
  const closed: any[] = open.length ? [] : ((await getJson(`https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(s.id)}&closed=true`)) ?? []);
  return polymarketPayout(open[0] ?? closed[0], s.yes, asOfMs);
}
