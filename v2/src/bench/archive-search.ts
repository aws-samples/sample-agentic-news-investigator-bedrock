// SPDX-License-Identifier: MIT-0
import type { NewsItem } from "../types.js";

/**
 * Date-scoped search for the bench: why not leave search on and scope it to
 * results up to a date?
 *
 * The live `web_search` is Nova web grounding: the model queries today's web
 * index and writes an answer from today's pages. It has no as-of parameter in
 * the way we call it, and a publication-date filter would not be enough anyway:
 * pages are rewritten in place, many carry no date, and ranking itself reflects
 * what happened later. So the bench cannot date-scope the WEB.
 *
 * What it can date-scope is our own archive: every news item the workers
 * triaged is on the quote tape with its publication time (tape.ts, from
 * 2026-09-04). This module searches those items STRICTLY BEFORE the event being
 * replayed, so the agent gets real research — the prints, speeches and wraps
 * that preceded the event — with no lookahead by construction.
 *
 * What it is not: the web. No reference pages (a FedWatch number, a contract's
 * rules), nothing our pollers did not carry, summaries rather than full text.
 * A bench with it on is closer to live than search-off, not equal to it.
 */

const STOP = new Set([
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was", "were", "be", "as", "at", "by", "with",
  "from", "that", "this", "it", "its", "what", "when", "how", "why", "will", "did", "does", "has", "have", "after", "before",
  "latest", "news", "today", "current", "recent",
]);

export function searchTerms(query: string): string[] {
  const out: string[] = [];
  for (const raw of query.toLowerCase().split(/[^a-z0-9.%$-]+/)) {
    const t = raw.replace(/^[.$-]+|[.-]+$/g, "");
    if (t.length < 2 || STOP.has(t) || out.includes(t)) continue;
    out.push(t);
  }
  return out;
}

export interface ArchiveHit {
  item: NewsItem;
  score: number;
}

/**
 * Items published strictly before `asOfMs` (and within `lookbackDays`), ranked
 * by how many query terms they contain — headline matches count three times a
 * summary match — then by recency. An item must contain at least half the
 * terms, so a long question does not return everything that mentions "rate".
 */
export function rankArchive(
  items: NewsItem[],
  query: string,
  asOfMs: number,
  opts: { limit?: number; lookbackDays?: number; excludeId?: string } = {},
): ArchiveHit[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const fromMs = asOfMs - (opts.lookbackDays ?? 30) * 86_400_000;
  const need = Math.max(1, Math.ceil(terms.length / 2));
  const hits: ArchiveHit[] = [];
  for (const item of items) {
    const at = Date.parse(item.published_at);
    if (!Number.isFinite(at) || at >= asOfMs || at < fromMs || item.id === opts.excludeId) continue;
    const head = item.headline.toLowerCase();
    const body = `${item.summary ?? ""} ${item.enrichment?.summary ?? ""}`.toLowerCase();
    let matched = 0;
    let score = 0;
    for (const t of terms) {
      const inHead = head.includes(t);
      const inBody = body.includes(t);
      if (inHead || inBody) matched++;
      score += (inHead ? 3 : 0) + (inBody ? 1 : 0);
    }
    if (matched < need) continue;
    hits.push({ item, score });
  }
  hits.sort((a, b) => b.score - a.score || Date.parse(b.item.published_at) - Date.parse(a.item.published_at));
  return hits.slice(0, opts.limit ?? 8);
}

/** What the agent reads in place of a web observation. Says plainly what it is and where it stops. */
export function renderArchive(hits: ArchiveHit[], query: string, asOfMs: number): string {
  const asOf = new Date(asOfMs).toISOString();
  const head =
    `ARCHIVE SEARCH (not the live web): news this desk's feeds carried before ${asOf}, matching "${query}". ` +
    "Nothing published after that time is included, and reference pages are not covered.";
  if (hits.length === 0) return `${head}\nNo matching items in the archive.`;
  const lines = hits.map((h) => {
    const summary = (h.item.enrichment?.summary || h.item.summary || "").replace(/\s+/g, " ").trim().slice(0, 400);
    return `- ${h.item.published_at} [${h.item.source_family}] ${h.item.headline}${summary ? ` — ${summary}` : ""}`;
  });
  return [head, ...lines].join("\n");
}

/** A search function for one bench: closes over the window's archive, takes the as-of per call. */
export function archiveSearcher(items: NewsItem[]): (query: string, asOfMs: number, excludeId?: string) => Promise<string> {
  return async (query, asOfMs, excludeId) => renderArchive(rankArchive(items, query, asOfMs, { excludeId }), query, asOfMs);
}
