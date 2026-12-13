// SPDX-License-Identifier: MIT-0
/**
 * Builds the Polymarket US catalogue the replay bench searches as of each event
 * (quotes/polymarket-us.ts, V2_BENCH_POLYMARKET=us). Read-only against the public gateway.
 *
 *   npx tsx src/polymarket-us-catalog.ts --from 2026-11-13T00:00:00Z [--out <path>]
 *
 * Keeps every market that could have been open at or after --from: all of politics, finance,
 * macro, technology, geopolitics, culture, climate and science, and crypto price markets with a
 * horizon of a day or longer. Left out on purpose: sports, and intraday crypto (5-minute to hourly
 * up/down windows and hourly strike ladders — about 125 strikes an hour per coin, which would
 * drown every search and is not what a news-driven desk trades).
 */
import { writeFileSync } from "node:fs";
import { toUsMarket, usCatalogPath, type UsMarket } from "./quotes/polymarket-us.js";

const GATEWAY = "https://gateway.polymarket.us";
const CATEGORIES = ["politics", "finance", "macro", "technology", "geopolitics", "culture", "climate", "science"];
const INTRADAY = /-(updown-(5m|15m|1h)|above-hr|range-hr)(-|$)/;

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(`--${flag}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function page(path: string, q: Record<string, string | number>): Promise<any> {
  const qs = Object.entries(q)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(`${GATEWAY}/${path}?${qs}`, { headers: { "user-agent": "fin-bench/0.1" }, signal: AbortSignal.timeout(90_000) });
      if (r.ok) return await r.json();
      if (attempt >= 3) throw new Error(`${path} ${r.status}`);
    } catch (e) {
      if (attempt >= 3) throw e;
    }
    await new Promise((res) => setTimeout(res, 2_000 * (attempt + 1)));
  }
}

async function main(): Promise<void> {
  const from = arg("from", "");
  if (!Number.isFinite(Date.parse(from))) throw new Error("--from <ISO time> is required (the bench window's start)");
  const out = arg("out", usCatalogPath());
  const found = new Map<string, UsMarket>();
  const keep = (m: any): void => {
    const u = toUsMarket(m);
    if (u) found.set(u.slug, u);
  };

  for (const category of CATEGORIES) {
    for (let offset = 0; ; ) {
      const ms: any[] = (await page("v1/markets", { limit: 500, offset, categories: category, endDateMin: from }))?.markets ?? [];
      ms.forEach(keep);
      offset += ms.length;
      if (ms.length < 500) break;
    }
    console.log(`[pmus-catalog] ${category}: ${found.size} markets so far`);
  }

  // Crypto by event, so intraday events are skipped without keeping their strike ladders.
  let events = 0;
  for (let offset = 0; ; ) {
    const evs: any[] = (await page("v1/events", { limit: 500, offset, categories: "crypto", endDateMin: from }))?.events ?? [];
    for (const ev of evs) {
      if (INTRADAY.test(String(ev?.slug ?? "")) || INTRADAY.test(String(ev?.seriesSlug ?? ""))) continue;
      events++;
      (ev?.markets ?? []).forEach(keep);
    }
    offset += evs.length;
    if (offset % 5000 === 0) console.log(`[pmus-catalog] crypto: ${offset} events paged, ${events} kept`);
    if (evs.length < 500) break;
  }
  console.log(`[pmus-catalog] crypto: ${events} daily-or-longer events kept`);

  writeFileSync(out, JSON.stringify({ built_at: new Date().toISOString(), from, markets: [...found.values()] }));
  console.log(`[pmus-catalog] wrote ${found.size} markets to ${out}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
