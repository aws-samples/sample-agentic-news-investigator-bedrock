// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import {
  parseStrandsVariant, baseModelId, strandsRates, strandsCostUsd, effortFields, tokenCeiling,
} from "../src/strands-data.js";
import { getStrategy, parseVariantList } from "../src/strategy.js";

describe("strands variant names", () => {
  it("parses model, effort and tag", () => {
    expect(parseStrandsVariant("live")).toBeNull();
    expect(parseStrandsVariant("strands:deepseek.v3.2")).toEqual({ modelId: "deepseek.v3.2" });
    expect(parseStrandsVariant("strands:us.anthropic.claude-opus-5-5@high~b")).toEqual({
      modelId: "us.anthropic.claude-opus-5-5", effort: "high", tag: "b",
    });
    expect(parseStrandsVariant("strands:openai.gpt-oss-120b-1:0~x")).toEqual({ modelId: "openai.gpt-oss-120b-1:0", tag: "x" });
  });
  it("rejects malformed names", () => {
    expect(() => parseStrandsVariant("strands:")).toThrow(/missing model id/);
    expect(() => parseStrandsVariant("strands:m@turbo")).toThrow(/effort must be/);
    expect(() => parseStrandsVariant("strands:m~")).toThrow(/empty tag/);
  });
  it("survives the --variants list parser, model ids with dots and colons included", () => {
    expect(parseVariantList("live,strands:us.openai.gpt-6.2-sol@high, strands:openai.gpt-oss-120b-1:0")).toEqual([
      "live", "strands:us.openai.gpt-6.2-sol@high", "strands:openai.gpt-oss-120b-1:0",
    ]);
  });
});

describe("strands rates and cost", () => {
  it("ignores the geo prefix", () => {
    expect(baseModelId("us.anthropic.claude-opus-5-5")).toBe("anthropic.claude-opus-5-5");
    expect(baseModelId("global.xai.grok-4.7")).toBe("xai.grok-4.7");
    expect(baseModelId("deepseek.v3.2")).toBe("deepseek.v3.2");
    expect(strandsRates("us.anthropic.claude-opus-5-5", {})).toEqual({ inputPerMTok: 4, outputPerMTok: 20 });
  });
  it("throws on an unpriced model instead of running it without a budget stop", () => {
    expect(() => strandsRates("us.zai.glm-5.3", {})).toThrow(/no token rates/);
  });
  it("takes rates from V2_STRANDS_RATES, with or without the prefix", () => {
    const env = { V2_STRANDS_RATES: '{"zai.glm-5.3":[1,3],"us.anthropic.claude-opus-5-5":[5,25]}' };
    expect(strandsRates("us.zai.glm-5.3", env)).toEqual({ inputPerMTok: 1, outputPerMTok: 3 });
    expect(strandsRates("us.anthropic.claude-opus-5-5", env)).toEqual({ inputPerMTok: 5, outputPerMTok: 25 });
    expect(() => strandsRates("m", { V2_STRANDS_RATES: "nope" })).toThrow(/not JSON/);
    expect(() => strandsRates("m", { V2_STRANDS_RATES: '{"m":"1,2"}' })).toThrow(/must be/);
  });
  it("costs cache writes at 1.25x and reads at 0.1x the input rate", () => {
    const r = { inputPerMTok: 4, outputPerMTok: 20 };
    expect(strandsCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, r)).toBeCloseTo(4);
    expect(strandsCostUsd({ inputTokens: 0, outputTokens: 100_000 }, r)).toBeCloseTo(2);
    expect(strandsCostUsd({ inputTokens: 0, outputTokens: 0, cacheWriteInputTokens: 1_000_000, cacheReadInputTokens: 1_000_000 }, r)).toBeCloseTo(5.4);
  });
  it("maps effort to the vendor's request field and refuses unverified vendors", () => {
    expect(effortFields("us.anthropic.claude-opus-5-5", undefined)).toBeUndefined();
    expect(effortFields("us.anthropic.claude-opus-5-5", "high")).toEqual({ output_config: { effort: "high" } });
    expect(effortFields("us.openai.gpt-6.2-sol", "high")).toEqual({ reasoning: { effort: "high" } });
    expect(() => effortFields("deepseek.v3.2", "high")).toThrow(/no verified/);
    expect(() => effortFields("openai.gpt-oss-120b-1:0", "high")).toThrow(/no verified/);
  });
  it("turns the per-run dollar budget into a token ceiling", () => {
    expect(tokenCeiling(3, { inputPerMTok: 4, outputPerMTok: 20 })).toBe(750_000);
    expect(tokenCeiling(0, { inputPerMTok: 4, outputPerMTok: 20 })).toBe(50_000);
  });
});

describe("strands strategy registration", () => {
  it("builds a strategy for a priced model and names it after the variant", () => {
    const s = getStrategy("strands:us.anthropic.claude-opus-5-5~b");
    expect(s.name).toBe("strands:us.anthropic.claude-opus-5-5~b");
    expect(s.description).toMatch(/Strands Agents/);
  });
  it("fails before any spend on an unpriced model or an unverified effort field", () => {
    expect(() => getStrategy("strands:us.zai.glm-5.3")).toThrow(/no token rates/);
    expect(() => getStrategy("strands:deepseek.v3.2@high")).toThrow(/no verified/);
    expect(() => getStrategy("nope")).toThrow(/strands:<bedrock model id>/);
  });
});
