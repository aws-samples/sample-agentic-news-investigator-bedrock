// SPDX-License-Identifier: MIT-0
import type { ScoreItem } from "./score.js";

/**
 * The desk's own scored record, shown back to the agent (V2_TRACK_RECORD=1).
 *
 * Why: score.ts scores every decision at 1h/1d/7d, but until 2026-11-22 only the reports read
 * the result. The investigator states a confidence on every action ("your probability that the
 * direction is right") and never learned whether its 0.55s were right 55% of the time, which
 * triggers produced its good trades, or how often the instrument it passed on went up anyway.
 * This module turns SCOREQ rows into a short block for the book context and into per-symbol
 * outcomes for get_decision_history.
 *
 * Pure: no I/O, no clock. Everything is computed AS OF an instant, using only horizons that had
 * matured by then (decided_at + horizon <= asOf), so the bench can replay an event with exactly
 * the record that existed at the time (track-record-io.ts supplies the rows).
 *
 * What a score is (score.ts): the round-trip return in the decision's direction — a buy enters at
 * the ask and is valued at the bid; a sell is positive when the price fell afterwards (for an
 * exit: selling was right); a hold is the counterfactual buy of its watch symbol and is NOT
 * sign-flipped (positive = the instrument rose after the desk passed).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Below this many scored samples a rate is not shown to the agent at all. */
export const MIN_SAMPLE = 20;

export type Trigger = "news" | "sweep" | "price alert" | "exit deadline" | "daily review" | "curiosity";

/** Which loop raised the decision, from the action id pipeline.ts files the score under. */
export function triggerOf(newsId: string): Trigger {
  if (newsId.startsWith("watch-")) return "price alert";
  if (newsId.startsWith("timestop-")) return "exit deadline";
  if (newsId.startsWith("review-")) return "daily review";
  if (newsId.startsWith("sweep")) return "sweep";
  if (newsId.startsWith("curiosity")) return "curiosity";
  return "news";
}

export interface Outcome {
  symbol: string;
  kind: string;
  action: "buy" | "sell" | "hold";
  confidence: number;
  trigger: Trigger;
  decidedAt: string;
  /** Return in the decision's direction once the horizon had matured as of the cut; else undefined. */
  ret1d?: number;
  ret7d?: number;
}

/**
 * The scored outcomes visible at `asOfMs`: real (not dry-run) decisions inside the lookback, each
 * carrying only the horizons that had matured by then. A horizon scored as null (no quote) is dropped.
 */
export function outcomesAsOf(items: readonly ScoreItem[], asOfMs: number, lookbackDays: number): Outcome[] {
  const out: Outcome[] = [];
  const fromMs = asOfMs - lookbackDays * DAY;
  for (const it of items) {
    if (it.dry_run) continue;
    const decidedMs = Date.parse(it.decided_at);
    if (!Number.isFinite(decidedMs) || decidedMs < fromMs || decidedMs > asOfMs) continue;
    const matured = (h: number, v: number | null | undefined) =>
      typeof v === "number" && Number.isFinite(v) && decidedMs + h <= asOfMs ? v : undefined;
    const ret1d = matured(DAY, it.ret_1d);
    const ret7d = matured(7 * DAY, it.ret_7d);
    if (ret1d === undefined && ret7d === undefined) continue;
    out.push({
      symbol: it.symbol,
      kind: String(it.kind),
      action: it.action,
      confidence: it.confidence,
      trigger: triggerOf(it.news_id),
      decidedAt: it.decided_at,
      ...(ret1d !== undefined ? { ret1d } : {}),
      ...(ret7d !== undefined ? { ret7d } : {}),
    });
  }
  return out.sort((a, b) => a.decidedAt.localeCompare(b.decidedAt));
}

export interface Rate {
  n: number;
  /** Share with a positive return, 0..1; null when n = 0. */
  right: number | null;
  /** Mean return; null when n = 0. */
  mean: number | null;
}

export function rate(values: readonly (number | undefined)[]): Rate {
  const xs = values.filter((v): v is number => v !== undefined);
  if (xs.length === 0) return { n: 0, right: null, mean: null };
  return {
    n: xs.length,
    right: xs.filter((v) => v > 0).length / xs.length,
    mean: xs.reduce((s, v) => s + v, 0) / xs.length,
  };
}

/** Stated-confidence buckets for the calibration line. */
export const CONFIDENCE_BUCKETS: readonly { label: string; lo: number; hi: number }[] = [
  { label: "0.50–0.59", lo: 0.5, hi: 0.6 },
  { label: "0.60–0.69", lo: 0.6, hi: 0.7 },
  { label: "0.70+", lo: 0.7, hi: 1.01 },
];

export interface TrackRecord {
  lookbackDays: number;
  buys: { d1: Rate; d7: Rate };
  sells: { d1: Rate; d7: Rate };
  holds: { d1: Rate };
  /** Buys by stated confidence: mean stated vs realized share right at 1d. */
  calibration: { label: string; stated: number | null; d1: Rate }[];
  byTrigger: { trigger: Trigger; d1: Rate }[];
  byKind: { kind: string; d1: Rate }[];
}

function groupRates<K extends string>(rows: readonly Outcome[], key: (o: Outcome) => K): { key: K; d1: Rate }[] {
  const groups = new Map<K, Outcome[]>();
  for (const o of rows) {
    const k = key(o);
    groups.set(k, [...(groups.get(k) ?? []), o]);
  }
  return [...groups.entries()]
    .map(([k, os]) => ({ key: k, d1: rate(os.map((o) => o.ret1d)) }))
    .filter((g) => g.d1.n > 0)
    .sort((a, b) => b.d1.n - a.d1.n);
}

export function summarize(outcomes: readonly Outcome[], lookbackDays: number): TrackRecord {
  const buys = outcomes.filter((o) => o.action === "buy");
  const sells = outcomes.filter((o) => o.action === "sell");
  const holds = outcomes.filter((o) => o.action === "hold");
  return {
    lookbackDays,
    buys: { d1: rate(buys.map((o) => o.ret1d)), d7: rate(buys.map((o) => o.ret7d)) },
    sells: { d1: rate(sells.map((o) => o.ret1d)), d7: rate(sells.map((o) => o.ret7d)) },
    holds: { d1: rate(holds.map((o) => o.ret1d)) },
    calibration: CONFIDENCE_BUCKETS.map((b) => {
      const inBucket = buys.filter((o) => o.confidence >= b.lo && o.confidence < b.hi && o.ret1d !== undefined);
      return {
        label: b.label,
        stated: inBucket.length ? inBucket.reduce((s, o) => s + o.confidence, 0) / inBucket.length : null,
        d1: rate(inBucket.map((o) => o.ret1d)),
      };
    }),
    byTrigger: groupRates(buys, (o) => o.trigger).map((g) => ({ trigger: g.key, d1: g.d1 })),
    byKind: groupRates(buys, (o) => o.kind).map((g) => ({ kind: g.key, d1: g.d1 })),
  };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const signed = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(1)}%`);
const enough = (r: Rate) => r.n >= MIN_SAMPLE;
const line = (r: Rate) => `n=${r.n}, right ${pct(r.right)}, mean ${signed(r.mean)}`;

/**
 * The block appended to the book context, or null until something has MIN_SAMPLE scored samples.
 * A rate on fewer samples is left out, not labelled: the first bench (2026-11-22) showed the agent
 * a 0.70+ bucket marked "(thin)" at n=9 and it shaded a fair value on it anyway. The closing line
 * says what the block is for: correcting a stated probability, not chasing last month's best bucket.
 */
export function renderTrackRecord(tr: TrackRecord): string | null {
  const lines: string[] = [];
  if (enough(tr.buys.d1)) {
    lines.push(`- Buys after 1 day: ${line(tr.buys.d1)}.${enough(tr.buys.d7) ? ` After 7 days: ${line(tr.buys.d7)}.` : ""}`);
    const cal = tr.calibration.filter((c) => enough(c.d1));
    if (cal.length > 0) {
      lines.push(
        `- Calibration of buys (stated confidence → share right after 1 day): ` +
          cal.map((c) => `${c.label} stated ${pct(c.stated)} → ${pct(c.d1.right)} (n=${c.d1.n})`).join("; ") +
          ".",
      );
    }
    const triggers = tr.byTrigger.filter((g) => enough(g.d1));
    if (triggers.length > 1) {
      lines.push(`- Buys by what raised them, after 1 day: ${triggers.map((g) => `${g.trigger} ${line(g.d1)}`).join("; ")}.`);
    }
    const kinds = tr.byKind.filter((g) => enough(g.d1));
    if (kinds.length > 1) {
      lines.push(`- Buys by instrument, after 1 day: ${kinds.map((g) => `${g.kind} ${line(g.d1)}`).join("; ")}.`);
    }
  }
  if (enough(tr.sells.d1)) {
    lines.push(
      `- Sells after 1 day (right = the price fell after you sold; a negative mean is what selling gave up): ${line(tr.sells.d1)}.`,
    );
  }
  if (enough(tr.holds.d1)) {
    lines.push(
      `- Holds (no action taken; the instrument you named, whether you held it or passed on it): it was higher a day later in ${pct(tr.holds.d1.right)} of ${tr.holds.d1.n} cases, mean ${signed(tr.holds.d1.mean)}.`,
    );
  }
  if (lines.length === 0) return null;
  return [
    `Track record (this desk's own decisions over the last ${tr.lookbackDays} days, scored after the fact at round-trip prices; "right" = the price moved your way; only figures with at least ${MIN_SAMPLE} samples are shown):`,
    ...lines,
    `Use it to correct yourself, not to chase: where the realized share is below what you stated, your probabilities there have run high — shade them or ask for more evidence.`,
  ].join("\n");
}

/** One call for callers that only want the text. */
export function trackRecordBlock(items: readonly ScoreItem[], asOfMs: number, lookbackDays: number): string | null {
  return renderTrackRecord(summarize(outcomesAsOf(items, asOfMs, lookbackDays), lookbackDays));
}

export interface SymbolOutcome {
  at: string;
  action: string;
  confidence: number;
  /** Return in the decision's direction, as a fraction; absent until the horizon matured. */
  ret_1d?: number;
  ret_7d?: number;
}

/**
 * The scored outcomes of past decisions on one symbol, newest first, for get_decision_history.
 * Trades take the `max` slots before holds: a position re-checked every two hours would otherwise
 * fill the list with holds and push out the buy and the sell that matter.
 */
export function outcomesForSymbol(items: readonly ScoreItem[], symbol: string, asOfMs: number, max = 8): SymbolOutcome[] {
  const round = (x: number) => Math.round(x * 10_000) / 10_000;
  const all = outcomesAsOf(
    items.filter((it) => it.symbol === symbol),
    asOfMs,
    3650,
  ).reverse();
  const kept = [...all.filter((o) => o.action !== "hold"), ...all.filter((o) => o.action === "hold")].slice(0, max);
  return kept
    .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
    .map((o) => ({
      at: o.decidedAt,
      action: o.action,
      confidence: o.confidence,
      ...(o.ret1d !== undefined ? { ret_1d: round(o.ret1d) } : {}),
      ...(o.ret7d !== undefined ? { ret_7d: round(o.ret7d) } : {}),
    }));
}
