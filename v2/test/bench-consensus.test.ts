// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import {
  voteOf, pairwiseAgreement, consensusTrade, defaultPanel, consensusReport, renderConsensus, type Vote,
} from "../src/bench/consensus.js";
import type { BenchRow, VariantRun } from "../src/bench/run.js";

const row = (variant: string, news_id: string, r: Partial<BenchRow>): BenchRow => ({
  news_id, headline: news_id, materiality: 0.7, variant, cost_usd: 0.1, ...r,
});
const run = (variant: string, rows: BenchRow[]): VariantRun => ({ variant, rows } as VariantRun);

describe("voteOf", () => {
  it("folds the prediction side into the sign", () => {
    expect(voteOf(row("a", "e", { action: "buy", symbol: "kxfed:YES", confidence: 0.6 }))).toMatchObject({ kind: "trade", base: "KXFED", sign: 1 });
    expect(voteOf(row("a", "e", { action: "buy", symbol: "KXFED:NO", confidence: 0.6 }))).toMatchObject({ kind: "trade", base: "KXFED", sign: -1 });
    expect(voteOf(row("a", "e", { action: "sell", symbol: "KXFED:NO", confidence: 0.6 }))).toMatchObject({ base: "KXFED", sign: 1 });
    expect(voteOf(row("a", "e", { action: "sell", symbol: "ES=F", confidence: 0.6 }))).toMatchObject({ base: "ES=F", sign: -1 });
  });
  it("abstains for errors, skips, uninvestigated events and the default zero-confidence hold", () => {
    expect(voteOf(row("a", "e", {})).kind).toBe("abstain");
    expect(voteOf(row("a", "e", { action: "buy", symbol: "X", errored: true })).kind).toBe("abstain");
    expect(voteOf(row("a", "e", { skipped: "yield" })).kind).toBe("abstain");
    expect(voteOf(row("a", "e", { action: "hold", confidence: 0 })).kind).toBe("abstain");
    expect(voteOf(row("a", "e", { action: "hold", confidence: 0.7 })).kind).toBe("hold");
  });
});

describe("pairwiseAgreement", () => {
  it("separates same trade, both hold, opposite and different instrument", () => {
    const a = run("a", [
      row("a", "e1", { action: "buy", symbol: "K1:YES", confidence: 0.6 }),
      row("a", "e2", { action: "hold", confidence: 0.7 }),
      row("a", "e3", { action: "buy", symbol: "K3:YES", confidence: 0.6 }),
      row("a", "e4", { action: "buy", symbol: "K4:YES", confidence: 0.6 }),
      row("a", "e5", { action: "buy", symbol: "K5:YES", confidence: 0.6 }),
      row("a", "e6", { action: "hold", confidence: 0 }),
    ]);
    const b = run("b", [
      row("b", "e1", { action: "sell", symbol: "K1:NO", confidence: 0.6 }),
      row("b", "e2", { action: "hold", confidence: 0.8 }),
      row("b", "e3", { action: "buy", symbol: "K3:NO", confidence: 0.6 }),
      row("b", "e4", { action: "buy", symbol: "OTHER:YES", confidence: 0.6 }),
      row("b", "e5", { action: "hold", confidence: 0.6 }),
      row("b", "e6", { action: "buy", symbol: "K6:YES", confidence: 0.6 }),
    ]);
    const [p] = pairwiseAgreement([a, b]);
    expect(p).toMatchObject({
      both_voted: 5, same_trade: 1, both_held: 1, opposite: 1, different_instrument: 1, both_traded: 3, same_action_class: 4,
    });
    expect(p.agreement).toBeCloseTo(2 / 5);
  });
});

describe("consensusTrade", () => {
  const t = (variant: string, base: string, sign: 1 | -1, ret_1d: number | null = 0.02): Vote => ({ variant, news_id: "e", kind: "trade", base, sign, ret_1d });
  const h = (variant: string): Vote => ({ variant, news_id: "e", kind: "hold" });
  const x = (variant: string): Vote => ({ variant, news_id: "e", kind: "abstain" });

  it("unanimous needs every voter; abstainers do not block but one voter is not a consensus", () => {
    expect(consensusTrade([t("a", "K", 1), t("b", "K", 1), t("c", "K", 1)], "unanimous")).toMatchObject({ base: "K", sign: 1, agreeing: 3 });
    expect(consensusTrade([t("a", "K", 1), t("b", "K", 1), h("c")], "unanimous")).toBeNull();
    expect(consensusTrade([t("a", "K", 1), t("b", "K", 1), x("c")], "unanimous")).toMatchObject({ agreeing: 2, voters: 2 });
    expect(consensusTrade([t("a", "K", 1), x("b"), x("c")], "unanimous")).toBeNull();
  });
  it("majority and any2", () => {
    const two_of_three = [t("a", "K", 1, 0.04), t("b", "K", 1, 0.02), h("c")];
    expect(consensusTrade(two_of_three, "majority")).toMatchObject({ agreeing: 2, ret_1d: expect.closeTo(0.03) });
    const two_of_four = [t("a", "K", 1), t("b", "K", 1), h("c"), t("d", "K", -1)];
    expect(consensusTrade(two_of_four, "majority")).toBeNull();
    expect(consensusTrade(two_of_four, "any2")).toMatchObject({ agreeing: 2 });
    expect(consensusTrade([t("a", "K", 1), t("b", "K", -1)], "any2")).toBeNull();
  });
});

describe("panel and report", () => {
  it("lets each model vote once and keeps non-strands variants out", () => {
    expect(defaultPanel(["live", "strands:m1", "strands:m1~b", "strands:m2"])).toEqual(["strands:m1", "strands:m2"]);
    expect(defaultPanel(["live", "no-mandate"])).toEqual(["live", "no-mandate"]);
    expect(defaultPanel(["strands:m1~a", "strands:m1~b"])).toEqual(["strands:m1~a", "strands:m1~b"]);
  });
  it("scores rules against single models and renders narrow tables", () => {
    const runs = [
      run("strands:m1", [
        row("strands:m1", "e1", { action: "buy", symbol: "K1:YES", confidence: 0.6, ret_1d: 0.1 }),
        row("strands:m1", "e2", { action: "buy", symbol: "K2:YES", confidence: 0.6, ret_1d: -0.2 }),
      ]),
      run("strands:m2", [
        row("strands:m2", "e1", { action: "buy", symbol: "K1:YES", confidence: 0.6, ret_1d: 0.1 }),
        row("strands:m2", "e2", { action: "hold", confidence: 0.7 }),
      ]),
    ];
    const rep = consensusReport(runs);
    expect(rep.panel).toEqual(["strands:m1", "strands:m2"]);
    expect(rep.singles[0]).toMatchObject({ trades: 2, mean_ret_1d: expect.closeTo(-0.05), hit_rate_1d: 0.5 });
    const unanimous = rep.rules.find((r) => r.name === "unanimous")!;
    expect(unanimous).toMatchObject({ voted: 2, trades: 1, mean_ret_1d: expect.closeTo(0.1), hit_rate_1d: 1 });
    const text = renderConsensus(rep);
    expect(text).toContain("A = strands:m1  (votes)");
    expect(text).toMatch(/\| A-B\s+\| 2\s+\| 50%/);
    expect(Math.max(...text.split("\n").filter((l) => l.startsWith("|")).map((l) => l.length))).toBeLessThan(80);
  });
});
