// SPDX-License-Identifier: MIT-0
import type { BenchRow, VariantRun } from "./run.js";

/**
 * Offline consensus over a bench's variants: how often do different models make
 * the same call on the same event, and would a hardcoded voting rule ("trade
 * only when they agree") have beaten any single one of them? Pure — it reads the
 * rows the bench already produced, so every rule is tested with no extra LLM
 * spend and no synthesis prompt (a judge model would bring its own bias back in).
 *
 * Read the output with these in mind:
 *  - Each variant walks its own simulated book, so two models can disagree
 *    because their books differ, not their reading of the event.
 *  - Models read the same news through the same tools, so their errors are
 *    correlated: agreement is weaker evidence than independent votes would be.
 *  - Agreement between two different models means little without the same
 *    model's agreement with itself (run it twice: `strands:<model>~b`).
 *  - "Same call" is same instrument and same direction. Two models expressing
 *    one thesis through different instruments count as `different_instrument`.
 */

export type VoteKind = "trade" | "hold" | "abstain";

export interface Vote {
  variant: string;
  news_id: string;
  kind: VoteKind;
  /** Instrument with the prediction side folded into the sign: `KXFED-25DEC:NO` bought = (KXFED-25DEC, -1). */
  base?: string;
  sign?: 1 | -1;
  ret_1d?: number | null;
}

/**
 * A row as a vote. Abstain = the variant has no opinion on record: not
 * investigated, errored, declined by its own admission rule, or the default
 * zero-confidence hold of a run that never called submit_decision (for a
 * weaker model that is a tool-use failure, not a view).
 */
export function voteOf(row: BenchRow): Vote {
  const v: Vote = { variant: row.variant, news_id: row.news_id, kind: "abstain" };
  if (!row.action || row.errored || row.skipped) return v;
  if (row.action === "hold") {
    if (!row.confidence) return v;
    return { ...v, kind: "hold" };
  }
  if ((row.action !== "buy" && row.action !== "sell") || !row.symbol) return v;
  const sym = row.symbol.toUpperCase();
  let base = sym;
  let sign: 1 | -1 = row.action === "buy" ? 1 : -1;
  const m = /^(.*):(YES|NO)$/.exec(sym);
  if (m) {
    base = m[1];
    if (m[2] === "NO") sign = sign === 1 ? -1 : 1;
  }
  return { ...v, kind: "trade", base, sign, ret_1d: row.ret_1d ?? null };
}

export interface PairAgreement {
  a: string;
  b: string;
  /** Events both variants voted on (neither abstained). */
  both_voted: number;
  /** Both traded or both held. */
  same_action_class: number;
  both_traded: number;
  /** Both traded the same instrument in the same direction. */
  same_trade: number;
  /** Both traded the same instrument in opposite directions. */
  opposite: number;
  /** Both traded, different instruments. */
  different_instrument: number;
  /** Both held. */
  both_held: number;
  /** (same_trade + both_held) / both_voted — the headline number. */
  agreement: number | null;
}

function votesByEvent(runs: VariantRun[]): Map<string, Map<string, Vote>> {
  const out = new Map<string, Map<string, Vote>>();
  for (const run of runs) {
    for (const row of run.rows) {
      let m = out.get(row.news_id);
      if (!m) out.set(row.news_id, (m = new Map()));
      m.set(run.variant, voteOf(row));
    }
  }
  return out;
}

export function pairwiseAgreement(runs: VariantRun[]): PairAgreement[] {
  const byEvent = votesByEvent(runs);
  const out: PairAgreement[] = [];
  for (let i = 0; i < runs.length; i++) {
    for (let j = i + 1; j < runs.length; j++) {
      const p: PairAgreement = {
        a: runs[i].variant, b: runs[j].variant, both_voted: 0, same_action_class: 0, both_traded: 0,
        same_trade: 0, opposite: 0, different_instrument: 0, both_held: 0, agreement: null,
      };
      for (const votes of byEvent.values()) {
        const x = votes.get(p.a);
        const y = votes.get(p.b);
        if (!x || !y || x.kind === "abstain" || y.kind === "abstain") continue;
        p.both_voted++;
        if (x.kind === y.kind) p.same_action_class++;
        if (x.kind === "hold" && y.kind === "hold") p.both_held++;
        if (x.kind === "trade" && y.kind === "trade") {
          p.both_traded++;
          if (x.base !== y.base) p.different_instrument++;
          else if (x.sign === y.sign) p.same_trade++;
          else p.opposite++;
        }
      }
      p.agreement = p.both_voted ? (p.same_trade + p.both_held) / p.both_voted : null;
      out.push(p);
    }
  }
  return out;
}

export interface TradeStats {
  name: string;
  /** Events the voter(s) had a view on. */
  voted: number;
  trades: number;
  /** Trades with a 1-day return. */
  scored: number;
  mean_ret_1d: number | null;
  hit_rate_1d: number | null;
}

function stats(name: string, voted: number, rets: Array<number | null>): TradeStats {
  const scored = rets.filter((r): r is number => typeof r === "number");
  return {
    name,
    voted,
    trades: rets.length,
    scored: scored.length,
    mean_ret_1d: scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null,
    hit_rate_1d: scored.length ? scored.filter((r) => r > 0).length / scored.length : null,
  };
}

export type Rule = "unanimous" | "majority" | "any2";
export const RULES: Rule[] = ["unanimous", "majority", "any2"];

/**
 * The trade a rule takes on one event, if any. Only panel members who voted
 * count, and at least two must have: one model alone is not a consensus.
 *  - unanimous: every voter trades the same instrument the same way.
 *  - majority: more than half of the voters do.
 *  - any2: at least two do.
 * The return is the mean of the agreeing voters' 1-day returns (they hold the
 * same instrument and direction; YES-bought and NO-sold expressions differ only
 * by the spread).
 */
export function consensusTrade(votes: Vote[], rule: Rule): { base: string; sign: 1 | -1; ret_1d: number | null; agreeing: number; voters: number } | null {
  const voters = votes.filter((v) => v.kind !== "abstain");
  if (voters.length < 2) return null;
  const groups = new Map<string, Vote[]>();
  for (const v of voters) {
    if (v.kind !== "trade") continue;
    const k = `${v.base}|${v.sign}`;
    groups.set(k, [...(groups.get(k) ?? []), v]);
  }
  let best: Vote[] = [];
  for (const g of groups.values()) if (g.length > best.length) best = g;
  const need = rule === "unanimous" ? voters.length : rule === "majority" ? Math.floor(voters.length / 2) + 1 : 2;
  if (best.length < Math.max(2, need)) return null;
  const rets = best.map((v) => v.ret_1d).filter((r): r is number => typeof r === "number");
  return {
    base: best[0].base!,
    sign: best[0].sign!,
    ret_1d: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : null,
    agreeing: best.length,
    voters: voters.length,
  };
}

/**
 * Who votes by default: the `strands:` variants (one harness, so the votes
 * differ by model only), minus a `~tag` repeat whose untagged twin is present
 * (the same model must not vote twice). With fewer than two of those, everyone.
 */
export function defaultPanel(variants: string[]): string[] {
  const strands = variants.filter((v) => v.startsWith("strands:") || v.startsWith("oneshot:"));
  const panel = strands.filter((v) => {
    const t = v.indexOf("~");
    return t < 0 || !strands.includes(v.slice(0, t));
  });
  return panel.length >= 2 ? panel : variants;
}

export interface ConsensusReport {
  panel: string[];
  pairs: PairAgreement[];
  singles: TradeStats[];
  rules: TradeStats[];
}

export function consensusReport(runs: VariantRun[], panel: string[] = defaultPanel(runs.map((r) => r.variant))): ConsensusReport {
  const byEvent = votesByEvent(runs);
  const singles = runs.map((run) => {
    const votes = run.rows.map(voteOf);
    return stats(
      run.variant,
      votes.filter((v) => v.kind !== "abstain").length,
      votes.filter((v) => v.kind === "trade").map((v) => v.ret_1d ?? null),
    );
  });
  const rules = RULES.map((rule) => {
    let voted = 0;
    const rets: Array<number | null> = [];
    for (const votes of byEvent.values()) {
      const panelVotes = panel.map((p) => votes.get(p)).filter((v): v is Vote => !!v);
      if (panelVotes.filter((v) => v.kind !== "abstain").length < 2) continue;
      voted++;
      const t = consensusTrade(panelVotes, rule);
      if (t) rets.push(t.ret_1d);
    }
    return stats(rule, voted, rets);
  });
  return { panel, pairs: pairwiseAgreement(runs), singles, rules };
}

const pct = (x: number | null, digits = 0) => (x === null ? "n/a" : `${(x * 100).toFixed(digits)}%`);

function table(header: string[], rows: string[][]): string {
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => "| " + r.map((c, i) => c.padEnd(w[i])).join(" | ") + " |";
  return [line(header), "|" + w.map((n) => "-".repeat(n + 2)).join("|") + "|", ...rows.map(line)].join("\n");
}

/** Variant names are long model ids; the tables use letters and a legend. */
export function renderConsensus(r: ConsensusReport): string {
  const names = r.singles.map((s) => s.name);
  const letter = (name: string) => String.fromCharCode(65 + names.indexOf(name));
  const legend = names.map((n) => `  ${letter(n)} = ${n}${r.panel.includes(n) ? "  (votes)" : ""}`).join("\n");
  const pairs = table(
    ["pair", "both", "agree", "same trade", "both hold", "opposite", "diff instr"],
    r.pairs.map((p) => [
      `${letter(p.a)}-${letter(p.b)}`, String(p.both_voted), pct(p.agreement), String(p.same_trade),
      String(p.both_held), String(p.opposite), String(p.different_instrument),
    ]),
  );
  const perf = table(
    ["who", "voted", "trades", "scored", "ret 1d", "hit 1d"],
    [...r.singles.map((s) => ({ ...s, name: letter(s.name) })), ...r.rules].map((s) => [
      s.name, String(s.voted), String(s.trades), String(s.scored), pct(s.mean_ret_1d, 2), pct(s.hit_rate_1d),
    ]),
  );
  return [
    "Variants:", legend, "",
    "Pairwise agreement (events both had a view on; agree = same trade or both hold):", pairs, "",
    "Single models vs voting rules over the panel (a rule trades only what >= 2 voters agree on):", perf,
  ].join("\n");
}
