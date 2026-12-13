// SPDX-License-Identifier: MIT-0
import { describe, it, expect } from "vitest";
import type { ScoreItem } from "../src/score.js";
import {
  MIN_SAMPLE,
  outcomesAsOf,
  outcomesForSymbol,
  rate,
  renderTrackRecord,
  summarize,
  trackRecordBlock,
  triggerOf,
} from "../src/track-record.js";
import { agentSdkStrategy, VARIANTS } from "../src/strategy.js";

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T12:00:00Z");
let seq = 0;
function item(over: Partial<ScoreItem> & { daysAgo: number }, asOfMs = T0): ScoreItem {
  const { daysAgo, ...rest } = over;
  const decided_at = new Date(asOfMs - daysAgo * DAY).toISOString();
  return {
    pk: "SCOREQ",
    sk: `D#${decided_at}#n${seq++}`,
    news_id: `nws_${seq}`,
    symbol: "KXTEST-26:YES",
    kind: "prediction",
    action: "buy",
    confidence: 0.55,
    decided_at,
    dry_run: false,
    degraded: false,
    price0: 0.5,
    ...rest,
  };
}

describe("triggerOf", () => {
  it("names the loop from the action id", () => {
    expect(triggerOf("nws_01ABC")).toBe("news");
    expect(triggerOf("nws_01ABC#2")).toBe("news");
    expect(triggerOf("watch-KXFED-26DEC:YES-1793")).toBe("price alert");
    expect(triggerOf("timestop-KXFED-26DEC:YES-1793")).toBe("exit deadline");
    expect(triggerOf("review-2026-11-03#1")).toBe("daily review");
    expect(triggerOf("sweep-2026-11-03T12")).toBe("sweep");
    expect(triggerOf("curiosity-17")).toBe("curiosity");
  });
});

describe("outcomesAsOf (no lookahead)", () => {
  it("keeps only horizons that had matured by the cut", () => {
    const rows = [
      item({ daysAgo: 10, ret_1d: 0.1, ret_7d: -0.2 }), // both matured
      item({ daysAgo: 3, ret_1d: 0.05, ret_7d: 0.4 }), // 7d scored later than the cut
      item({ daysAgo: 0.5, ret_1d: 0.3 }), // 1d not matured yet
    ];
    const out = outcomesAsOf(rows, T0, 60);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ ret1d: 0.1, ret7d: -0.2 });
    expect(out[1].ret1d).toBe(0.05);
    expect(out[1].ret7d).toBeUndefined();
  });
  it("drops dry runs, unscoreable horizons, decisions after the cut and those outside the lookback", () => {
    const rows = [
      item({ daysAgo: 5, ret_1d: 0.1, dry_run: true }),
      item({ daysAgo: 5, ret_1d: null, ret_7d: null }),
      item({ daysAgo: -2, ret_1d: 0.1 }),
      item({ daysAgo: 90, ret_1d: 0.1, ret_7d: 0.1 }),
    ];
    expect(outcomesAsOf(rows, T0, 60)).toHaveLength(0);
  });
  it("an earlier cut sees an earlier record", () => {
    const rows = [item({ daysAgo: 10, ret_1d: 0.1 }), item({ daysAgo: 2, ret_1d: -0.1 })];
    expect(outcomesAsOf(rows, T0, 60)).toHaveLength(2);
    expect(outcomesAsOf(rows, T0 - 5 * DAY, 60)).toHaveLength(1);
  });
});

describe("rate", () => {
  it("counts a positive return as right and averages", () => {
    const r = rate([0.1, -0.1, 0.3, undefined]);
    expect(r.n).toBe(3);
    expect(r.right).toBeCloseTo(2 / 3);
    expect(r.mean).toBeCloseTo(0.1);
    expect(rate([])).toEqual({ n: 0, right: null, mean: null });
    expect(rate([0])).toMatchObject({ right: 0 }); // flat is not right
  });
});

describe("summarize and render", () => {
  const rows: ScoreItem[] = [
    ...Array.from({ length: 12 }, (_, i) => item({ daysAgo: 10 + i, confidence: 0.55, ret_1d: i < 5 ? 0.1 : -0.1, ret_7d: -0.05 })),
    ...Array.from({ length: 8 }, (_, i) => item({ daysAgo: 10 + i, confidence: 0.65, news_id: `sweep-${i}`, ret_1d: i < 6 ? 0.2 : -0.2 })),
    ...Array.from({ length: 4 }, (_, i) => item({ daysAgo: 9, action: "sell", news_id: `watch-x-${i}`, ret_1d: i < 3 ? 0.05 : -0.05 })),
    ...Array.from({ length: 10 }, (_, i) => item({ daysAgo: 9, action: "hold", ret_1d: i < 3 ? 0.1 : -0.02 })),
  ];
  const tr = summarize(outcomesAsOf(rows, T0, 60), 60);

  it("separates buys, sells and holds", () => {
    expect(tr.buys.d1.n).toBe(20);
    expect(tr.buys.d1.right).toBeCloseTo(11 / 20);
    expect(tr.buys.d7.n).toBe(12);
    expect(tr.sells.d1).toMatchObject({ n: 4, right: 0.75 });
    expect(tr.holds.d1).toMatchObject({ n: 10, right: 0.3 });
  });
  it("sets stated confidence against the realized share right", () => {
    const [low, mid, high] = tr.calibration;
    expect(low.label).toBe("0.50–0.59");
    expect(low.stated).toBeCloseTo(0.55);
    expect(low.d1.right).toBeCloseTo(5 / 12);
    expect(mid.stated).toBeCloseTo(0.65);
    expect(mid.d1.right).toBe(0.75);
    expect(high.d1.n).toBe(0);
  });
  it("groups buys by trigger, largest first", () => {
    expect(tr.byTrigger.map((g) => [g.trigger, g.d1.n])).toEqual([
      ["news", 12],
      ["sweep", 8],
    ]);
  });
  it("renders only figures with enough samples and says how to read them", () => {
    const text = renderTrackRecord(tr)!;
    expect(text.split("\n")[0]).toContain("Track record (this desk's own decisions over the last 60 days");
    expect(text.split("\n")[0]).toContain(`at least ${MIN_SAMPLE} samples`);
    expect(text).toContain("Buys after 1 day: n=20, right 55%");
    // 12 and 8 samples per bucket, 12 after 7 days, 4 sells, 10 holds: all below the floor, none shown.
    expect(text).not.toContain("After 7 days");
    expect(text).not.toContain("Calibration");
    expect(text).not.toContain("Sells after 1 day");
    expect(text).not.toContain("Holds");
    expect(text).not.toContain("thin");
    expect(text).toContain("Use it to correct yourself, not to chase");
  });
  it("shows a bucket, a trigger split, sells and holds once each has enough samples", () => {
    const many: ScoreItem[] = [
      ...Array.from({ length: 30 }, (_, i) => item({ daysAgo: 10 + i * 0.1, confidence: 0.55, ret_1d: i < 12 ? 0.1 : -0.1, ret_7d: 0.05 })),
      ...Array.from({ length: 25 }, (_, i) => item({ daysAgo: 12 + i * 0.1, confidence: 0.65, news_id: `sweep-${i}`, ret_1d: i < 20 ? 0.2 : -0.2 })),
      ...Array.from({ length: 5 }, (_, i) => item({ daysAgo: 9, confidence: 0.75, ret_1d: -0.3 })),
      ...Array.from({ length: 22 }, (_, i) => item({ daysAgo: 9, action: "sell", ret_1d: i < 11 ? 0.05 : -0.05 })),
      ...Array.from({ length: 40 }, (_, i) => item({ daysAgo: 9, action: "hold", ret_1d: i < 10 ? 0.1 : -0.02 })),
    ];
    const text = trackRecordBlock(many, T0, 60)!;
    expect(text).toContain("0.50–0.59 stated 55% → 40% (n=30); 0.60–0.69 stated 65% → 80% (n=25).");
    expect(text).not.toContain("0.70+"); // five samples
    expect(text).toContain("news n=35");
    expect(text).toContain("sweep n=25");
    expect(text).toContain("Sells after 1 day");
    expect(text).toContain("it was higher a day later in 25% of 40 cases");
  });
  it("renders nothing before anything is scored", () => {
    expect(trackRecordBlock([], T0, 60)).toBeNull();
    expect(trackRecordBlock([item({ daysAgo: 0.2, ret_1d: 0.1 })], T0, 60)).toBeNull();
  });
});

describe("outcomesForSymbol", () => {
  it("returns that symbol's scored decisions, newest first, rounded", () => {
    const rows = [
      item({ daysAgo: 20, symbol: "A", ret_1d: 0.123456, ret_7d: -0.5 }),
      item({ daysAgo: 3, symbol: "A", action: "sell", ret_1d: 0.02 }),
      item({ daysAgo: 3, symbol: "B", ret_1d: 0.9 }),
    ];
    const out = outcomesForSymbol(rows, "A", T0);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ action: "sell", ret_1d: 0.02 });
    expect(out[0].ret_7d).toBeUndefined();
    expect(out[1]).toMatchObject({ ret_1d: 0.1235, ret_7d: -0.5 });
  });
  it("gives trades the slots before holds", () => {
    const rows = [
      item({ daysAgo: 12, symbol: "A", action: "buy", ret_1d: 0.1 }),
      ...Array.from({ length: 10 }, (_, i) => item({ daysAgo: 10 - i * 0.5, symbol: "A", action: "hold", ret_1d: 0.01 })),
      item({ daysAgo: 2, symbol: "A", action: "sell", ret_1d: -0.1 }),
    ];
    const out = outcomesForSymbol(rows, "A", T0, 4);
    expect(out.map((o) => o.action)).toEqual(["sell", "hold", "hold", "buy"]);
  });
});

describe("strategy seam", () => {
  const calls: (string | undefined)[] = [];
  const investigateFn = async (_i: unknown, _h: unknown, _s: unknown, _t: unknown, bookContext: string | undefined) => {
    calls.push(bookContext);
    return { decisions: [], costUsd: 0, numTurns: 0, degraded: false, errored: false, summary: "" } as never;
  };
  const input = { item: { id: "x" } as never, hypotheses: [], bookContext: "BOOK", trackRecord: "RECORD" };

  it("the live strategy ignores a supplied record with the flag off", async () => {
    const live = agentSdkStrategy({ investigateFn });
    expect(live.wantsTrackRecord).toBe(false);
    await live.decide(input);
    expect(calls.at(-1)).toBe("BOOK");
  });
  it("the track-record variant appends it to the book context", async () => {
    const s = agentSdkStrategy({ investigateFn, trackRecord: true });
    expect(s.wantsTrackRecord).toBe(true);
    await s.decide(input);
    expect(calls.at(-1)).toBe("BOOK\nRECORD");
    await s.decide({ ...input, trackRecord: null });
    expect(calls.at(-1)).toBe("BOOK");
    expect(VARIANTS["track-record"]().wantsTrackRecord).toBe(true);
  });
});
