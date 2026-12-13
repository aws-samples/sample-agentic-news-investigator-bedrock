// SPDX-License-Identifier: MIT-0
import type { TokenRates } from "./strands-data.js";

/**
 * Pure scoring for the triage-model comparison (triage-models.ts): the same
 * news items, the same triage prompt, several models as the filter. What it can
 * and cannot say:
 *  - It CAN say how each model's admit set differs from the baseline's, what it
 *    costs, how often its reply is not the JSON the prompt asks for, and — for
 *    events the live arm investigated — whether the model would have let through
 *    the ones that became trades and stopped the ones that ended in a hold.
 *  - It CANNOT value an event only a new model admits: nobody investigated it.
 *    Those are listed so they can be benched (`npm run replay`), not scored.
 *  - The live truth is itself filtered by the live triage model, so recall on
 *    live trades flatters whichever model is closest to it.
 */

export interface TriageCall {
  materiality: number;
  event_type: string;
  /** The reply needed the lenient parser (prose or fences around the JSON). */
  lenient?: boolean;
  ms: number;
  inputTokens: number;
  outputTokens: number;
}

export interface LiveTruth {
  /** The live arm ran an investigation on this event (a non-errored `v2-decision`). */
  investigated: boolean;
  /** …and it ended in at least one buy or sell. */
  traded: boolean;
}

export interface TriageModelRow {
  id: string;
  at: string;
  family: string;
  headline: string;
  /** null = the call failed or the reply could not be parsed at all. */
  calls: Record<string, TriageCall | null>;
  live?: LiveTruth;
}

/**
 * A reply as JSON text: strict first (optionally fenced, as the live parser
 * accepts), else the outermost {...} — some models wrap the object in a
 * sentence. Returns null when there is no object at all.
 */
export function extractJson(text: string): { json: string; lenient: boolean } | null {
  const strict = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  if (strict.startsWith("{") && strict.endsWith("}")) {
    try {
      JSON.parse(strict);
      return { json: strict, lenient: false };
    } catch {
      // fall through to the lenient cut
    }
  }
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  const cut = text.slice(a, b + 1);
  try {
    JSON.parse(cut);
    return { json: cut, lenient: true };
  } catch {
    return null;
  }
}

export interface TriageModelScore {
  model: string;
  /** Items with a usable verdict. */
  ok: number;
  failed: number;
  lenient: number;
  admitted: number;
  /** Same admit/decline call as the baseline, over items both answered. */
  agree_with_baseline: number | null;
  /** Admitted here, declined by the baseline — nobody knows what these are worth. */
  only_this: number;
  /** Admitted by the baseline, declined here. */
  only_baseline: number;
  /** Of the events the live arm traded on: how many this model admits / how many it answered. */
  live_trades_admitted: number;
  live_trades: number;
  /** Of the events the live arm investigated and held: how many this model would also have paid to investigate. */
  live_holds_admitted: number;
  live_holds: number;
  cost_usd: number;
  cost_per_1k_usd: number | null;
  mean_ms: number | null;
}

export function scoreTriageModel(
  rows: TriageModelRow[],
  model: string,
  baseline: string,
  threshold: number,
  rates: TokenRates,
): TriageModelScore {
  const pass = (c: TriageCall | null | undefined) => !!c && c.materiality >= threshold;
  const s: TriageModelScore = {
    model, ok: 0, failed: 0, lenient: 0, admitted: 0, agree_with_baseline: null, only_this: 0, only_baseline: 0,
    live_trades_admitted: 0, live_trades: 0, live_holds_admitted: 0, live_holds: 0, cost_usd: 0, cost_per_1k_usd: null, mean_ms: null,
  };
  let both = 0;
  let same = 0;
  let ms = 0;
  for (const r of rows) {
    const c = r.calls[model];
    if (!c) {
      s.failed++;
      continue;
    }
    s.ok++;
    ms += c.ms;
    if (c.lenient) s.lenient++;
    s.cost_usd += (c.inputTokens * rates.inputPerMTok + c.outputTokens * rates.outputPerMTok) / 1e6;
    if (pass(c)) s.admitted++;
    const b = r.calls[baseline];
    if (b) {
      both++;
      if (pass(c) === pass(b)) same++;
      else if (pass(c)) s.only_this++;
      else s.only_baseline++;
    }
    if (r.live?.investigated) {
      if (r.live.traded) {
        s.live_trades++;
        if (pass(c)) s.live_trades_admitted++;
      } else {
        s.live_holds++;
        if (pass(c)) s.live_holds_admitted++;
      }
    }
  }
  s.agree_with_baseline = both ? same / both : null;
  s.cost_per_1k_usd = s.ok ? (s.cost_usd / s.ok) * 1000 : null;
  s.mean_ms = s.ok ? ms / s.ok : null;
  return s;
}

/** Events a model admits that the baseline declines, strongest first: the list to bench. */
export function onlyAdmittedBy(rows: TriageModelRow[], model: string, baseline: string, threshold: number): TriageModelRow[] {
  return rows
    .filter((r) => (r.calls[model]?.materiality ?? 0) >= threshold && r.calls[baseline] && r.calls[baseline]!.materiality < threshold)
    .sort((a, b) => b.calls[model]!.materiality - a.calls[model]!.materiality);
}

function table(header: string[], rows: string[][]): string {
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => "| " + r.map((c, i) => c.padEnd(w[i])).join(" | ") + " |";
  return [line(header), "|" + w.map((n) => "-".repeat(n + 2)).join("|") + "|", ...rows.map(line)].join("\n");
}

const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(0)}%`);

/** Two narrow tables (model ids are long, so letters and a legend). The first score is the baseline. */
export function renderTriageScores(scores: TriageModelScore[]): string {
  const letter = (i: number) => String.fromCharCode(65 + i);
  const legend = scores.map((s, i) => `  ${letter(i)} = ${s.model}${i === 0 ? "  (baseline)" : ""}`).join("\n");
  const filter = table(
    ["m", "ok", "fail", "admit", "agree", "+only", "-only", "trades kept", "holds kept"],
    scores.map((s, i) => [
      letter(i), String(s.ok), String(s.failed), String(s.admitted), pct(s.agree_with_baseline), String(s.only_this),
      String(s.only_baseline), `${s.live_trades_admitted}/${s.live_trades}`, `${s.live_holds_admitted}/${s.live_holds}`,
    ]),
  );
  const cost = table(
    ["m", "$/1k items", "mean ms", "lenient"],
    scores.map((s, i) => [
      letter(i), s.cost_per_1k_usd === null ? "n/a" : s.cost_per_1k_usd.toFixed(2),
      s.mean_ms === null ? "n/a" : s.mean_ms.toFixed(0), String(s.lenient),
    ]),
  );
  return [
    "Models:", legend, "",
    "Filter (agree = same admit/decline as A; +only / -only = admitted only by this model / only by A;",
    "trades kept = live trades this model admits; holds kept = live holds it would still pay to investigate):",
    filter, "", cost,
  ].join("\n");
}
