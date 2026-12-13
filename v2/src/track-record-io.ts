// SPDX-License-Identifier: MIT-0
import { config } from "./config.js";
import { listScoreItems, type ScoreItem } from "./score.js";
import { outcomesForSymbol, trackRecordBlock, type SymbolOutcome } from "./track-record.js";

/**
 * Reads for track-record.ts (which stays pure). The arm's SCOREQ rows, done and pending — a
 * pending row can already carry its 1-day score — cached for ten minutes: the record moves by a
 * few rows an hour and every investigation asks for it.
 *
 * The bench passes the event's own time as `asOfMs`. The rows are the live arm's, but
 * track-record.ts keeps only horizons that had matured by then, so a replayed event sees the
 * record as it stood, never an outcome from its own future.
 */
const TTL_MS = 10 * 60_000;
let cache: { at: number; items: ScoreItem[] } | null = null;

export async function scoreItems(nowMs = Date.now()): Promise<ScoreItem[]> {
  if (cache && nowMs - cache.at < TTL_MS) return cache.items;
  const [done, pending] = await Promise.all([listScoreItems("D#"), listScoreItems("P#")]);
  cache = { at: nowMs, items: [...done, ...pending] };
  return cache.items;
}

/** The book-context block as of `asOfMs`, or null (nothing scored, or the read failed). Never throws. */
export async function trackRecordAsOf(asOfMs = Date.now()): Promise<string | null> {
  try {
    return trackRecordBlock(await scoreItems(), asOfMs, config.trackRecordDays);
  } catch (e) {
    console.warn("[track-record] unavailable:", String(e).slice(0, 160));
    return null;
  }
}

/** Scored outcomes of past decisions on one symbol, newest first. Never throws. */
export async function symbolOutcomes(symbol: string, asOfMs = Date.now()): Promise<SymbolOutcome[]> {
  try {
    return outcomesForSymbol(await scoreItems(), symbol, asOfMs);
  } catch {
    return [];
  }
}
