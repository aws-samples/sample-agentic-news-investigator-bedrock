// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";

// Same server, same listing path as the Agent SDK runtime (test/tools.test.ts): the
// Strands harness must see exactly these tools, and a decision submitted through
// the bridge must land in the holder investigate() reads.
process.env.V2_UNIVERSE = "prediction";
process.env.V2_FAST_DESK = "1";
process.env.V2_EFFORT = "high";
const { buildFinTools } = await import("../src/tools.js");
const { mcpToolBridge, investigateStrands } = await import("../src/strands-investigate.js");

const item = {
  id: "n1", source_family: "rss", published_at: "2026-11-10T15:00:00Z", headline: "h", summary: "s",
  url: "https://example.com/a", tickers_hint: [],
} as any;

describe("strands tool bridge", () => {
  it("lists the fin tools with their JSON schemas, v6 fields included", async () => {
    const { server } = buildFinTools({ search: null, newsId: "t" });
    const { tools, close } = await mcpToolBridge(server);
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "get_decision_history", "get_portfolio", "get_positions", "get_recent_trades", "read_source",
        "resolve_instrument", "search_kalshi", "search_markets", "submit_decision", "web_search",
      ].sort(),
    );
    const submit = tools.find((t) => t.name === "submit_decision")!;
    expect(Object.keys((submit.inputSchema as any).properties)).toContain("fair_probability");
    expect(submit.description).toMatch(/Submit one action/);
    await close();
  });

  it("routes calls to the same handlers and returns MCP errors as text", async () => {
    const { server, holder } = buildFinTools({ search: null, newsId: "t" });
    const { tools, close } = await mcpToolBridge(server);
    const call = (name: string, args: unknown) => tools.find((t) => t.name === name)!.call(args);
    expect(await call("web_search", { query: "q" })).toMatch(/unavailable/);
    const ok = JSON.parse(await call("submit_decision", { action: "hold", confidence: 0.6, rationale: "r", evidence: [] }));
    expect(ok.ok).toBe(true);
    expect(holder.decisions).toHaveLength(1);
    // Invalid arguments come back as an error the model can read, not a throw.
    expect(await call("submit_decision", { action: "yolo" })).toMatch(/invalid|error/i);
    expect(holder.decisions).toHaveLength(1);
    await close();
  });
});

describe("investigateStrands", () => {
  const base = { modelId: "deepseek.v3.2", bench: true, nowIso: "2026-11-10T15:00:00Z" };

  it("returns what the model submitted through the tools, costed from usage", async () => {
    let seen: any;
    const res = await investigateStrands(item, ["h1"], null, "bench/x/strands/n1", "BOOK", {
      ...base,
      runFn: async (input) => {
        seen = input;
        await input.tools.find((t) => t.name === "submit_decision")!.call({
          action: "buy", symbol: "KXFED:YES", notional_usd: 1000, confidence: 0.7, rationale: "r", evidence: ["e"], fair_probability: 0.6,
        });
        return {
          errored: false, error: null, stopReason: "endTurn", finalText: "done", turns: 4, toolCalls: 3,
          usage: { inputTokens: 1_000_000, outputTokens: 100_000 }, messages: [],
        };
      },
    });
    expect(res.errored).toBe(false);
    expect(res.decisions).toHaveLength(1);
    expect(res.decisions[0]).toMatchObject({ action: "buy", symbol: "KXFED:YES", fair_probability: 0.6 });
    expect(res.costUsd).toBeCloseTo(0.62 + 0.185);
    expect(res.numTurns).toBe(4);
    expect(res.degraded).toBe(true);
    expect(seen.modelId).toBe("deepseek.v3.2");
    expect(seen.prompt).toContain("Investigate this news event");
    expect(seen.prompt).toContain("BOOK");
    expect(seen.systemPrompt.length).toBeGreaterThan(500);
    expect(seen.additionalRequestFields).toBeUndefined();
    expect(seen.maxTotalTokens).toBeGreaterThan(1_000_000);
  });

  it("defaults to a zero-confidence hold that names the tool-call count when nothing was submitted", async () => {
    const res = await investigateStrands(item, [], null, "t", undefined, {
      ...base,
      runFn: async () => ({
        errored: false, error: null, stopReason: "endTurn", finalText: "I think we should buy.", turns: 1, toolCalls: 0,
        usage: { inputTokens: 10, outputTokens: 10 }, messages: [],
      }),
    });
    expect(res.errored).toBe(false);
    expect(res.decisions).toEqual([expect.objectContaining({ action: "hold", confidence: 0 })]);
    expect(res.decisions[0].rationale).toMatch(/tool_calls=0/);
  });

  it("marks a harness failure as errored, never as a decision", async () => {
    const res = await investigateStrands(item, [], null, "t", undefined, {
      ...base,
      runFn: async () => { throw new Error("ModelError: Too many tokens"); },
    });
    expect(res.errored).toBe(true);
    expect(res.costUsd).toBe(0);
  });

  it("pins the live arm's effort on the Opus control", async () => {
    let extra: unknown;
    await investigateStrands(item, [], null, "t", undefined, {
      ...base,
      modelId: "us.anthropic.claude-opus-5-5",
      runFn: async (input) => {
        extra = input.additionalRequestFields;
        return { errored: false, error: null, stopReason: "endTurn", finalText: "", turns: 1, toolCalls: 0, usage: { inputTokens: 0, outputTokens: 0 }, messages: [] };
      },
    });
    expect(extra).toEqual({ output_config: { effort: "high" } });
  });
});
