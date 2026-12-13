// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import { extractJson, scoreTriageModel, onlyAdmittedBy, renderTriageScores, type TriageModelRow, type TriageCall } from "../src/triage-models-data.js";

const call = (materiality: number, extra: Partial<TriageCall> = {}): TriageCall => ({
  materiality, event_type: "macro", ms: 100, inputTokens: 1000, outputTokens: 100, ...extra,
});
const row = (id: string, calls: Record<string, TriageCall | null>, live?: TriageModelRow["live"]): TriageModelRow => ({
  id, at: `2026-11-10T0${id.length}:00:00Z`, family: "rss", headline: id, calls, ...(live ? { live } : {}),
});

describe("extractJson", () => {
  it("takes strict and fenced JSON as the live parser does", () => {
    expect(extractJson('{"materiality":0.5}')).toEqual({ json: '{"materiality":0.5}', lenient: false });
    expect(extractJson('```json\n{"materiality":0.5}\n```')).toEqual({ json: '{"materiality":0.5}', lenient: false });
  });
  it("cuts the object out of surrounding prose and flags it", () => {
    expect(extractJson('Here is my verdict: {"materiality":0.5} Hope that helps.')).toEqual({ json: '{"materiality":0.5}', lenient: true });
  });
  it("returns null when there is no parseable object", () => {
    expect(extractJson("not material")).toBeNull();
    expect(extractJson('{"materiality": ')).toBeNull();
  });
});

describe("scoreTriageModel", () => {
  const rows = [
    row("a", { base: call(0.6), m: call(0.7) }, { investigated: true, traded: true }),
    row("bb", { base: call(0.6), m: call(0.2) }, { investigated: true, traded: false }),
    row("ccc", { base: call(0.1), m: call(0.5, { lenient: true }) }, { investigated: false, traded: false }),
    row("dddd", { base: call(0.1), m: null }),
    row("eeeee", { base: call(0.5), m: call(0.1) }, { investigated: true, traded: true }),
  ];
  const rates = { inputPerMTok: 1, outputPerMTok: 5 };

  it("compares the admit set with the baseline and with what the live arm did", () => {
    const s = scoreTriageModel(rows, "m", "base", 0.45, rates);
    expect(s).toMatchObject({
      ok: 4, failed: 1, lenient: 1, admitted: 2, only_this: 1, only_baseline: 2,
      live_trades: 2, live_trades_admitted: 1, live_holds: 1, live_holds_admitted: 0,
    });
    expect(s.agree_with_baseline).toBeCloseTo(1 / 4);
    expect(s.cost_usd).toBeCloseTo(4 * (1000 * 1 + 100 * 5) / 1e6);
    expect(s.cost_per_1k_usd).toBeCloseTo(1.5);
    expect(s.mean_ms).toBe(100);
  });
  it("scores the baseline against itself as full agreement", () => {
    const s = scoreTriageModel(rows, "base", "base", 0.45, rates);
    expect(s).toMatchObject({ ok: 5, admitted: 3, agree_with_baseline: 1, only_this: 0, only_baseline: 0, live_trades_admitted: 2, live_holds_admitted: 1 });
  });
  it("lists what only the new model admits, strongest first", () => {
    expect(onlyAdmittedBy(rows, "m", "base", 0.45).map((r) => r.id)).toEqual(["ccc"]);
  });
  it("renders narrow tables with a legend", () => {
    const text = renderTriageScores([scoreTriageModel(rows, "base", "base", 0.45, rates), scoreTriageModel(rows, "m", "base", 0.45, rates)]);
    expect(text).toContain("A = base  (baseline)");
    expect(text).toMatch(/\| B\s+\| 4\s+\| 1\s+\| 2\s+\| 25%/);
    expect(Math.max(...text.split("\n").filter((l) => l.startsWith("|")).map((l) => l.length))).toBeLessThan(90);
  });
});
