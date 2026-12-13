// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import { parseOneshotVariant, parseEstimates, pickTrade, mostMoved, oneshotUserMessage, type PricedContract } from "../src/oneshot-data.js";

process.env.V2_UNIVERSE = "prediction";
const { oneshotDecide } = await import("../src/oneshot.js");
const { getStrategy } = await import("../src/strategy.js");

const sizing = { equityUsd: 100_000, minEdge: 0.05, kellyFraction: 0.25, maxPositionFrac: 0.06, maxBookFrac: 0.25, minNotionalUsd: 100 };
const c = (symbol: string, bid: number, ask: number, liquidityUsd?: number): PricedContract => ({ symbol, title: symbol, yesBid: bid, yesAsk: ask, liquidityUsd });

describe("oneshot variant names", () => {
  it("parses model and tag", () => {
    expect(parseOneshotVariant("live")).toBeNull();
    expect(parseOneshotVariant("oneshot:us.anthropic.claude-haiku-5-5")).toEqual({ modelId: "us.anthropic.claude-haiku-5-5" });
    expect(parseOneshotVariant("oneshot:deepseek.v3.2~b")).toEqual({ modelId: "deepseek.v3.2", tag: "b" });
    expect(() => parseOneshotVariant("oneshot:")).toThrow(/missing model/);
  });
  it("registers as a bench strategy and refuses an unpriced model", () => {
    expect(getStrategy("oneshot:deepseek.v3.2").description).toMatch(/no agent/);
    expect(() => getStrategy("oneshot:us.zai.glm-5.3")).toThrow(/no token rates/);
  });
});

describe("parseEstimates", () => {
  it("keeps valid estimates for asked contracts only, once each", () => {
    const text = 'Sure: {"contracts":[{"symbol":"A:YES","p_yes":0.6,"note":"n"},{"symbol":"A:YES","p_yes":0.9},{"symbol":"Z:YES","p_yes":0.5},{"symbol":"B:YES","p_yes":1.4}]}';
    expect(parseEstimates(text, ["A:YES", "B:YES"])).toEqual([{ symbol: "A:YES", p_yes: 0.6, note: "n" }]);
  });
  it("throws when there is no JSON", () => {
    expect(() => parseEstimates("no idea", ["A:YES"])).toThrow();
  });
});

describe("pickTrade", () => {
  it("buys YES at the ask at quarter-Kelly when the edge clears 5 points", () => {
    const pick = pickTrade([{ symbol: "A:YES", p_yes: 0.6, note: "" }], [c("A:YES", 0.38, 0.4)], sizing)!;
    expect(pick).toMatchObject({ symbol: "A:YES", fairProbability: 0.6, price: 0.4 });
    expect(pick.edge).toBeCloseTo(0.2);
    // 0.25 × 0.2 / 0.6 × 100k = 8,333 → capped at 6% of equity.
    expect(pick.notionalUsd).toBe(6000);
  });
  it("buys NO at 1 − bid when the estimate is below the market", () => {
    const pick = pickTrade([{ symbol: "A:YES", p_yes: 0.3, note: "" }], [c("A:YES", 0.4, 0.42)], sizing)!;
    expect(pick.symbol).toBe("A:NO");
    expect(pick.price).toBeCloseTo(0.6);
    expect(pick.fairProbability).toBeCloseTo(0.7);
    expect(pick.notionalUsd).toBe(6000);
  });
  it("sizes a small edge below the cap and respects book depth", () => {
    const pick = pickTrade([{ symbol: "A:YES", p_yes: 0.46, note: "" }], [c("A:YES", 0.39, 0.4)], sizing)!;
    expect(pick.notionalUsd).toBe(Math.round(0.25 * (0.06 / 0.6) * 100_000));
    const thin = pickTrade([{ symbol: "A:YES", p_yes: 0.6, note: "" }], [c("A:YES", 0.38, 0.4, 2000)], sizing)!;
    expect(thin.notionalUsd).toBe(500);
  });
  it("returns null under the minimum edge, inside the spread, or at the rails", () => {
    expect(pickTrade([{ symbol: "A:YES", p_yes: 0.44, note: "" }], [c("A:YES", 0.38, 0.4)], sizing)).toBeNull();
    expect(pickTrade([{ symbol: "A:YES", p_yes: 0.5, note: "" }], [c("A:YES", 0.42, 0.58)], sizing)).toBeNull();
    expect(pickTrade([{ symbol: "A:YES", p_yes: 0.5, note: "" }], [c("A:YES", 0.995, 0.999)], { ...sizing, minEdge: -1 })).toBeNull();
  });
  it("takes the largest edge across contracts", () => {
    const pick = pickTrade(
      [{ symbol: "A:YES", p_yes: 0.5, note: "" }, { symbol: "B:YES", p_yes: 0.2, note: "" }],
      [c("A:YES", 0.4, 0.42), c("B:YES", 0.5, 0.52)], sizing,
    )!;
    expect(pick.symbol).toBe("B:NO");
  });
  it("names the most-moved contract for a hold", () => {
    expect(mostMoved([{ symbol: "A:YES", p_yes: 0.41, note: "" }, { symbol: "B:YES", p_yes: 0.55, note: "" }], [c("A:YES", 0.4, 0.4), c("B:YES", 0.5, 0.52)])!.symbol).toBe("B:YES");
  });
});

describe("oneshotDecide", () => {
  const item = { id: "n1", source_family: "rss", published_at: "2026-11-10T15:00:00Z", headline: "Fed signals a cut", summary: "s", url: "u", tickers_hint: [] } as any;
  const deps = (reply: string, contracts = [{ symbol: "KXFED:YES", title: "Fed cuts in December" }]) => ({
    contracts: async () => contracts,
    price: async () => ({ bid: 0.38, ask: 0.4, liquidityUsd: 50_000 }),
    article: async () => "The chair said a cut is likely.",
    ask: async (_m: string, _s: string, user: string) => {
      expect(JSON.parse(user).contracts[0]).toMatchObject({ symbol: "KXFED:YES", yes_price: 0.39 });
      return { text: reply, inputTokens: 1_000_000, outputTokens: 0 };
    },
    transcript: async () => null,
  });
  const opts = { asOfMs: Date.parse(item.published_at), transcriptId: "t", bench: true };

  it("turns an edge into one sized buy with a fair probability and a 24 h exit", async () => {
    const r = await oneshotDecide(item, "deepseek.v3.2", opts, deps('{"contracts":[{"symbol":"KXFED:YES","p_yes":0.6,"note":"chair"}]}'));
    expect(r.errored).toBe(false);
    expect(r.decisions).toHaveLength(1);
    expect(r.decisions[0]).toMatchObject({ action: "buy", symbol: "KXFED:YES", notional_usd: 6000, fair_probability: 0.6, exit_by: "2026-11-11T15:00:00.000Z" });
    expect(r.decisions[0].limit_price).toBeCloseTo(0.5);
    expect(r.costUsd).toBeCloseTo(0.62);
  });
  it("holds with a real view when no edge clears the bar, watching the most-moved contract", async () => {
    const r = await oneshotDecide(item, "deepseek.v3.2", opts, deps('{"contracts":[{"symbol":"KXFED:YES","p_yes":0.41,"note":"not addressed"}]}'));
    expect(r.decisions[0]).toMatchObject({ action: "hold", confidence: 0.6, watch_symbol: "KXFED:YES" });
  });
  it("abstains at no cost when no contract matches", async () => {
    const r = await oneshotDecide(item, "deepseek.v3.2", opts, deps("{}", []));
    expect(r.decisions[0]).toMatchObject({ action: "hold", confidence: 0 });
    expect(r.costUsd).toBe(0);
    expect(r.errored).toBe(false);
  });
  it("marks a reply that is not JSON as errored, not as a decision", async () => {
    const r = await oneshotDecide(item, "deepseek.v3.2", opts, deps("I cannot say."));
    expect(r.errored).toBe(true);
  });
  it("puts the article and the mid price in the user message", () => {
    const msg = JSON.parse(oneshotUserMessage(item, null, [c("A:YES", 0.38, 0.4)]));
    expect(msg.item.article).toMatch(/no article text/);
    expect(msg.contracts[0].yes_price).toBe(0.39);
  });
});
