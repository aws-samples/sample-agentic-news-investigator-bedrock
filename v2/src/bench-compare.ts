// SPDX-License-Identifier: MIT-0
/**
 * Offline comparison of bench variants, across benches: reads the `bench-decision` rows the
 * bench wrote (pk BENCH#<bench>#<variant>#<news id>) and prints bench/consensus.ts over them —
 * pairwise agreement and the voting rules — with no model call. Use it to compare variants that
 * ran in different benches over the same window, or to try another voting panel.
 *   npx tsx src/bench-compare.ts --benches bench-a,bench-b [--panel "variant1,variant2"]   (arm env: V2_TABLE)
 * Read-only.
 */
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { config } from "./config.js";
import { ddb } from "./ledger.js";
import { consensusReport, renderConsensus } from "./bench/consensus.js";
import type { BenchRow, VariantRun } from "./bench/run.js";
import type { TradeDecision } from "./types.js";

const arg = (flag: string, fallback: string) => {
  const i = process.argv.indexOf(`--${flag}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

interface DecisionPayload {
  variant?: string;
  decisions?: TradeDecision[];
  errored?: boolean;
  cost_usd?: number;
  ret_1d?: number | null;
  ret_7d?: number | null;
  headline?: string;
}

async function benchRows(bench: string): Promise<Map<string, BenchRow[]>> {
  const prefix = `BENCH#${bench}#`;
  const byVariant = new Map<string, BenchRow[]>();
  let startKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new ScanCommand({
        TableName: config.table,
        FilterExpression: "begins_with(pk, :p) AND stage = :s",
        ExpressionAttributeValues: { ":p": prefix, ":s": "bench-decision" },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const row of (r.Items ?? []) as Array<{ pk: string; payload?: DecisionPayload }>) {
      const p = row.payload ?? {};
      const variant = p.variant ?? "";
      if (!variant) continue;
      const newsId = row.pk.slice(prefix.length + variant.length + 1);
      // The primary action, as bench/run.ts picks it: first trade, else the hold.
      const primary = p.decisions?.find((d) => d.action !== "hold") ?? p.decisions?.[0];
      const name = `${bench}/${variant}`;
      const list = byVariant.get(name) ?? [];
      list.push({
        news_id: newsId,
        headline: p.headline ?? newsId,
        materiality: 0,
        variant: name,
        cost_usd: p.cost_usd ?? 0,
        errored: p.errored === true,
        ...(primary && !p.errored
          ? {
              action: primary.action,
              symbol: primary.symbol ?? primary.watch_symbol,
              confidence: primary.confidence,
              ret_1d: p.ret_1d ?? null,
              ret_7d: p.ret_7d ?? null,
            }
          : {}),
      });
      byVariant.set(name, list);
    }
    startKey = r.LastEvaluatedKey;
  } while (startKey);
  return byVariant;
}

async function main(): Promise<void> {
  const benches = arg("benches", "").split(",").map((b) => b.trim()).filter(Boolean);
  if (benches.length === 0) throw new Error("--benches a[,b] is required");
  const runs: VariantRun[] = [];
  for (const b of benches) {
    for (const [variant, rows] of await benchRows(b)) runs.push({ variant, rows } as VariantRun);
  }
  if (runs.length < 2) throw new Error(`found ${runs.length} variant(s) with decisions in ${benches.join(", ")} on ${config.table}`);
  runs.sort((a, b) => a.variant.localeCompare(b.variant));
  const panel = arg("panel", "").split(",").map((v) => v.trim()).filter((v) => runs.some((r) => r.variant === v));
  for (const r of runs) console.log(`${r.variant}: ${r.rows.length} decisions, $${r.rows.reduce((s, x) => s + x.cost_usd, 0).toFixed(2)}`);
  console.log(`\n${renderConsensus(consensusReport(runs, panel.length >= 2 ? panel : runs.map((r) => r.variant)))}`);
}

// Entry point only: nothing imports this module.
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
