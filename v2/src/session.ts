// SPDX-License-Identifier: MIT-0
import type { Quote } from "./types.js";

/**
 * Regular trading sessions for exchange-listed equities (pure; no I/O).
 *
 * Why this exists (2026-11-11): the executor's only closed-venue test was quote
 * age (config.maxQuoteAgeSecs, 20 min). Yahoo's last regular print is the 16:00
 * close, so for 20 minutes after the bell a closing price passed as live — and
 * that is exactly when earnings 8-Ks land. Decisions made at 16:05–16:20 ET
 * filled at the pre-announcement close, a few percent better than the real
 * after-hours price, and such fills accounted for most of the paper arms'
 * realized equity P&L in the weeks before the fix. An
 * equity order placed outside the regular session now parks and fills at the
 * open, like any other closed venue.
 */

/** One regular session, epoch millis, end exclusive. */
export interface TradingSession {
  startMs: number;
  endMs: number;
}

/** A print this long after a session's end belongs to a later session: the period is stale, not the market shut. */
const LATE_PRINT_TOLERANCE_MS = 5 * 60_000;

/** US-listed symbol as Yahoo writes it: no exchange suffix (`.T`, `.L`), not a future (`=F`), pair (`=X`) or index (`^`). */
export function isUsListing(symbol: string): boolean {
  return /^[A-Z]{1,5}(-[A-Z])?$/.test(symbol);
}

const NY_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * Mon–Fri 09:30–16:00 New York time. No holiday or half-day calendar: on a
 * holiday there is no fresh print, so the staleness gate still refuses the fill.
 */
export function usRegularSessionOpen(ms: number): boolean {
  const parts = NY_CLOCK.formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = get("weekday");
  if (wd === "Sat" || wd === "Sun") return false;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

/** The clock rule, for quotes that carry no session of their own (historical bars, old tape rows). */
export function usEquityClosedAt(symbol: string, kind: string, ms: number): boolean {
  return kind === "equity" && isUsListing(symbol) && !usRegularSessionOpen(ms);
}

/**
 * Is this quote's venue outside its regular session at `nowMs`?
 * - A quote that carries the venue's own session (Yahoo `currentTradingPeriod`,
 *   which knows holidays, half-days and foreign exchanges) is closed outside it
 *   — unless its last print is later than that session's end, which means the
 *   period is yesterday's and the market is in fact trading.
 * - Otherwise a US-listed equity falls back to the New York clock.
 * - Everything else (crypto, FX, futures, prediction) is never closed by this
 *   rule; quote age alone decides, as before.
 */
export function sessionClosed(quote: Pick<Quote, "symbol" | "kind" | "asOfMs" | "session">, nowMs: number): boolean {
  const s = quote.session;
  if (s) {
    if (nowMs >= s.startMs && nowMs < s.endMs) return false;
    if (quote.asOfMs > s.endMs + LATE_PRINT_TOLERANCE_MS) return false;
    return true;
  }
  return usEquityClosedAt(quote.symbol, quote.kind, nowMs);
}
