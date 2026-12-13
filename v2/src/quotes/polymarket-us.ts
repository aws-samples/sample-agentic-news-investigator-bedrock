// SPDX-License-Identifier: MIT-0
/**
 * Polymarket US (the CFTC-regulated exchange, gateway.polymarket.us) as a BENCH-ONLY quote source.
 * The live arms price Polymarket contracts off the international venue (gamma-api / clob); this
 * module lets the replay bench ask "what would the same desk have done with the US catalogue and
 * the US book instead" (2026-11-22). Nothing live imports a network path from here.
 *
 * Selected by V2_BENCH_POLYMARKET:
 *   unset  — the bench as it always was (search_markets from the tape, quotes from the tape, then
 *            international minute history when V2_BENCH_PREDICTION_HISTORY=1);
 *   "intl" — quotes unchanged, but search_markets answers from the international venue's own
 *            as-of search (every market open at the event), so the baseline of a venue A/B
 *            discovers markets the same way the US run does rather than only what an arm saw;
 *   "us"   — lowercase prediction slugs resolve ONLY on Polymarket US (never the tape, never the
 *            international venue), search_markets answers from the US catalogue as of the event,
 *            and fills pay the US taker fee. Kalshi symbols are untouched in every mode.
 *   "all"  — all three venues at once: a slug listed on Polymarket US is priced there (with the
 *            fee), any other slug on the international venue as before, and search_markets
 *            returns Polymarket US, international and Kalshi hits interleaved, each labelled
 *            with its venue (in the bench search_kalshi only points at search_markets).
 *
 * Quotes: GET /v1/price-history with a custom range at fidelity=1 returns stored observations
 * about once a minute for any past instant. `longPrice` is the Yes ask and `shortPrice` is the
 * No ask (one minus the Yes bid), so unlike the international history this is a real spread.
 * No depth is published historically, so the liquidity cap cannot bind.
 *
 * Search: the gateway's /v1/search returns open events only, so the bench reads a catalogue file
 * built once per window by src/polymarket-us-catalog.ts (V2_PMUS_CATALOG) and filters it to
 * markets that existed and had not closed at the event. No prices are returned — today's price
 * for a past event is lookahead.
 *
 * Fees: taker fee = Θ × contracts × p × (1 − p) (docs.polymarket.us/fees). Θ defaults to the API
 * standard 0.0695 (V2_PMUS_FEE_COEF); the temporary 70% API rebate is not applied.
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config.js";
import type { FillCalc } from "../exec.js";
import type { MarketHit } from "./prediction.js";
import type { Quote, Resolution } from "../types.js";

const GATEWAY = "https://gateway.polymarket.us";
const UA = { "user-agent": "fin-bench/0.1" };
export const US_HISTORY_SOURCE = "polymarket-us-history";
/** Same freshness bound as the international history: a point more than 5 min old is no quote. */
const MAX_POINT_AGE_SECS = 300;

export type BenchPolymarketVenue = "us" | "intl" | "all" | null;

export function benchPolymarketVenue(): BenchPolymarketVenue {
  const v = (process.env.V2_BENCH_POLYMARKET ?? "").toLowerCase();
  return v === "us" || v === "intl" || v === "all" ? v : null;
}

/** Pure: round-robin merge of per-venue hit lists, so no venue's results crowd out another's. */
export function interleaveHits(lists: MarketHit[][], limit: number): MarketHit[] {
  const out: MarketHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; out.length < limit && lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      const h = l[i];
      if (!h || seen.has(h.symbol) || out.length >= limit) continue;
      seen.add(h.symbol);
      out.push(h);
    }
  }
  return out;
}

export function usFeeCoefficient(): number {
  const v = Number(process.env.V2_PMUS_FEE_COEF);
  return Number.isFinite(v) && v >= 0 && process.env.V2_PMUS_FEE_COEF !== undefined && process.env.V2_PMUS_FEE_COEF !== "" ? v : 0.0695;
}

export const usCatalogPath = (): string => process.env.V2_PMUS_CATALOG || join(tmpdir(), "fin-polymarket-us-catalog.json");

/** What the catalogue keeps of a US market (src/polymarket-us-catalog.ts writes these). */
export interface UsMarket {
  slug: string;
  question: string;
  /** The outcome within the event, e.g. "25 bps Increase" or "By December 31, 2026". */
  title?: string;
  category?: string;
  createdAt?: string;
  startDate?: string;
  endDate?: string;
  closed?: boolean;
  /** For price markets: the settlement instant (trading is over by then, before `endDate`). */
  windowEnd?: string;
}

/** Pure: the fields the catalogue keeps, from a gateway market object. */
export function toUsMarket(m: any): UsMarket | null {
  if (!m || typeof m.slug !== "string") return null;
  const s = (x: unknown): string | undefined => (typeof x === "string" && x.length > 0 ? x : undefined);
  return {
    slug: m.slug,
    question: s(m.question) ?? m.slug,
    ...(s(m.title) ? { title: s(m.title) } : {}),
    ...(s(m.category) ? { category: s(m.category) } : {}),
    ...(s(m.createdAt) ? { createdAt: s(m.createdAt) } : {}),
    ...(s(m.startDate) ? { startDate: s(m.startDate) } : {}),
    ...(s(m.endDate) ? { endDate: s(m.endDate) } : {}),
    ...(m.closed === true ? { closed: true } : {}),
    ...(s(m.assetPriceTerms?.windowEnd) ? { windowEnd: s(m.assetPriceTerms.windowEnd) } : {}),
  };
}

/**
 * Pure: did this market exist and still trade at asOfMs? A closed market's `endDate` is the moment
 * it closed (an early resolution moves it: "out by Nov 13" closed Nov 12 carries Nov 12), so it
 * bounds trading; an open market's `endDate` is only the scheduled date, and it is open now, so it
 * was open at any earlier instant after it was created. A price market stops at its window end.
 */
export function usMarketOpenAt(m: UsMarket, asOfMs: number): boolean {
  const born = Math.min(...[m.createdAt, m.startDate].map((x) => Date.parse(x ?? "")).filter((x) => Number.isFinite(x)));
  if (!Number.isFinite(born) || born > asOfMs) return false;
  const windowEnd = Date.parse(m.windowEnd ?? "");
  if (Number.isFinite(windowEnd) && asOfMs >= windowEnd) return false;
  if (!m.closed) return true;
  const end = Date.parse(m.endDate ?? "");
  return !Number.isFinite(end) || end > asOfMs;
}

/** The US venue titles its price markets by ticker ("BTC Price at 5:00PM ET"). */
const ALIAS: Record<string, string> = { bitcoin: "btc", ethereum: "eth", ether: "eth", solana: "sol", ripple: "xrp" };

const words = (q: string): string[] =>
  q
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);

/**
 * Pure: keyword search over a catalogue as of an instant — scored like the tape's marketsAsOf
 * (how many words of the query begin a word of question + outcome + slug), open markets only, best
 * score first, then the contract that ends soonest. At most `perEvent` outcomes of one question,
 * so a 100-strike ladder cannot fill the page. No prices.
 */
export function searchUsCatalog(catalog: UsMarket[], query: string, asOfMs: number, limit = 8, perEvent = 4): MarketHit[] {
  const ws = words(query);
  if (ws.length === 0) return [];
  const scored: { m: UsMarket; score: number; end: number }[] = [];
  for (const m of catalog) {
    // Whole words or their beginnings, never the middle of one: "iran" must not find "Miranda".
    const hay = words(`${m.question} ${m.title ?? ""} ${m.slug}`);
    const score = ws.reduce((n, w) => (hay.some((h) => h.startsWith(w) || (ALIAS[w] !== undefined && h === ALIAS[w])) ? n + 1 : n), 0);
    if (score === 0 || !usMarketOpenAt(m, asOfMs)) continue;
    const end = Date.parse(m.windowEnd ?? m.endDate ?? "");
    scored.push({ m, score, end: Number.isFinite(end) ? end : Number.MAX_SAFE_INTEGER });
  }
  scored.sort((a, b) => b.score - a.score || a.end - b.end || (a.m.slug < b.m.slug ? -1 : 1));
  const perQuestion = new Map<string, number>();
  const hits: MarketHit[] = [];
  for (const { m } of scored) {
    const key = `${m.question}|${(m.windowEnd ?? m.endDate ?? "").slice(0, 10)}`;
    const n = perQuestion.get(key) ?? 0;
    if (n >= perEvent) continue;
    perQuestion.set(key, n + 1);
    hits.push({
      symbol: `${m.slug}:YES`,
      venue: "polymarket-us",
      question: m.title && m.title !== m.question ? `${m.question} — ${m.title}` : m.question,
      ...(m.windowEnd ?? m.endDate ? { close_time: m.windowEnd ?? m.endDate } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** Pure: Θ × contracts × p × (1 − p), the US standard taker fee, unrounded. */
export function polymarketUsFee(contracts: number, price: number, coef = usFeeCoefficient()): number {
  if (!(contracts > 0) || !(price > 0) || !(price < 1)) return 0;
  return coef * contracts * price * (1 - price);
}

/**
 * Pure: a paper fill on a Polymarket US contract with the taker fee folded into the price the way
 * a real fill nets it (buys pay more, sells net less) — the shape of exec.ts withKalshiFee. Any
 * quote from another source is returned unchanged.
 */
export function withPolymarketUsFee(calc: FillCalc | null, quote: Quote, side: "buy" | "sell", coef = usFeeCoefficient()): FillCalc | null {
  if (!calc || quote.source !== US_HISTORY_SOURCE) return calc;
  const fee = polymarketUsFee(1, calc.fillPrice, coef);
  const p = Math.round((side === "buy" ? calc.fillPrice + fee : calc.fillPrice - fee) * 1e8) / 1e8;
  return { fillPrice: p, slippageBps: ((p - quote.price) / quote.price) * 1e4 * (side === "buy" ? 1 : -1) };
}

/** Pure: the depth a history quote is given — a fraction of the market's lifetime volume in USD. */
export function estimatedDepthUsd(lifetimeVolumeUsd: number, frac = config.benchDepthVolumeFrac): number {
  return Math.round(Math.max(0, lifetimeVolumeUsd) * frac * 100) / 100;
}

export interface UsPricePoint {
  timestamp: number;
  longPrice: number;
  shortPrice: number;
}

/**
 * Pure: the quote for one side from the last stored observation at or before asOfMs, or null when
 * there is none within five minutes or the book is one-sided. longPrice = Yes ask, shortPrice = No
 * ask, so Yes bid = 1 − shortPrice and No bid = 1 − longPrice.
 */
export function usQuoteFromHistory(symbol: string, yes: boolean, history: UsPricePoint[], asOfMs: number, liquidityUsd?: number): Resolution | null {
  const end = Math.floor(asOfMs / 1000);
  let p: UsPricePoint | null = null;
  for (const x of history) {
    if (!(x.timestamp <= end)) continue;
    if (!p || x.timestamp > p.timestamp) p = x;
  }
  if (!p || end - p.timestamp > MAX_POINT_AGE_SECS) return null;
  const yesAsk = Number(p.longPrice);
  const noAsk = Number(p.shortPrice);
  if (!(yesAsk > 0) || !(noAsk > 0) || !(yesAsk < 1) || !(noAsk < 1)) return null;
  const r3 = (x: number): number => Math.round(x * 1000) / 1000;
  const [bid, ask] = yes ? [r3(1 - noAsk), yesAsk] : [r3(1 - yesAsk), noAsk];
  if (!(bid > 0) || ask < bid) return null;
  const pointMs = p.timestamp * 1000;
  const quote: Quote = { symbol, kind: "prediction", price: r3((bid + ask) / 2), bid, ask, asOfMs: pointMs, source: US_HISTORY_SOURCE, ...(liquidityUsd !== undefined ? { liquidityUsd } : {}) };
  return {
    ok: true,
    quote,
    meta: {
      hasBook: true,
      ageSecs: Math.max(0, Math.round((asOfMs - pointMs) / 1000)),
      indicativeOnly: false,
      note:
        liquidityUsd !== undefined
          ? "Polymarket US stored book observation (best bid/ask); liquidityUsd is an estimate from the market's lifetime volume, not a book"
          : "Polymarket US stored book observation (best bid/ask; depth unknown)",
    },
  } as Resolution;
}

// ---- I/O (bench only) ----

let catalog: UsMarket[] | null = null;
let bySlug: Map<string, UsMarket> | null = null;

/** The catalogue file, read once. Throws when it is missing: a US bench without one finds nothing. */
export function loadUsCatalog(): UsMarket[] {
  if (catalog) return catalog;
  const path = usCatalogPath();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`Polymarket US catalogue not readable at ${path} — build it with src/polymarket-us-catalog.ts (${(e as Error).message})`);
  }
  const list = Array.isArray(raw) ? raw : ((raw as any)?.markets ?? []);
  catalog = (list as UsMarket[]).filter((m) => m && typeof m.slug === "string");
  bySlug = new Map(catalog.map((m) => [m.slug, m]));
  return catalog;
}

export async function searchUsAsOf(query: string, asOfMs: number, limit = 8): Promise<MarketHit[]> {
  return searchUsCatalog(loadUsCatalog(), query, asOfMs, limit);
}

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

export async function usMarketFor(slug: string): Promise<UsMarket | null> {
  return usMarket(slug);
}

async function usMarket(slug: string): Promise<UsMarket | null> {
  try {
    loadUsCatalog();
  } catch {
    // no catalogue: fall through to the gateway
  }
  const known = bySlug?.get(slug);
  if (known) return known;
  return toUsMarket((await getJson(`${GATEWAY}/v1/market/slug/${encodeURIComponent(slug)}`))?.market);
}

/** Is this slug a Polymarket US market (catalogue first, then the gateway)? */
export async function listedOnPolymarketUs(slug: string): Promise<boolean> {
  return (await usMarket(slug)) !== null;
}

/** As-of quote for <slug>:YES|NO on Polymarket US, or null (not listed, not yet open, closed, or no observation). */
export async function polymarketUsAsOf(symbol: string, slug: string, yes: boolean, asOfMs: number): Promise<Resolution | null> {
  const m = await usMarket(slug);
  if (!m || !usMarketOpenAt(m, asOfMs)) return null;
  const end = Math.floor(asOfMs / 1000);
  const h = await getJson(
    `${GATEWAY}/v1/price-history?symbol=${encodeURIComponent(slug)}&fidelity=1&timestamp.startTimestamp=${end - 1800}&timestamp.endTimestamp=${end}`,
  );
  const r = usQuoteFromHistory(symbol, yes, (h?.history ?? []) as UsPricePoint[], asOfMs);
  if (!r || !r.ok || !(config.benchDepthVolumeFrac > 0)) return r;
  // Depth estimate (config.benchDepthVolumeFrac): lifetime contracts traded × this price.
  const traded = Number((await getJson(`${GATEWAY}/v1/markets/${encodeURIComponent(slug)}/bbo`))?.marketData?.sharesTraded);
  return Number.isFinite(traded) && traded >= 0
    ? usQuoteFromHistory(symbol, yes, (h?.history ?? []) as UsPricePoint[], asOfMs, estimatedDepthUsd(traded * r.quote.price))
    : r;
}
