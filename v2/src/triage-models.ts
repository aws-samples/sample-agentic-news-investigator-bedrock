// SPDX-License-Identifier: MIT-0
/**
 * Triage-model comparison: re-triage a window's real news items — the quote
 * tape's EVENT# snapshots, each item as it arrived — with several Bedrock
 * models through one path (Converse), same system prompt and user message as
 * the live triage, and compare what each would admit, at what cost, against
 * the first model (the baseline) and against what the live arm did with the
 * events it investigated. Scoring and its limits: triage-models-data.ts.
 *
 * Read-only on AWS (tape scan, NEWS# audit reads on this arm's table, model
 * calls); writes one JSON file. Like the bench and triage-ab, every model sees
 * no held positions and no recent investigations, so the baseline here is the
 * live triage MODEL, not the live triage's stored verdicts.
 *
 * Run with the arm's env (V2_ARM, V2_UNIVERSE, V2_TABLE … from its plist):
 *   npx tsx src/triage-models.ts --days 3 --end-days-ago 1 [--max 400] [--threshold 0.45] \
 *     [--models "us.anthropic.claude-haiku-4-5-20251001-v1:0,us.anthropic.claude-haiku-5-5,us.openai.gpt-6-luna,deepseek.v3.2"]
 * Output: tables on stdout and every verdict in v2/reports/triage-models-<stamp>.json.
 */
import { writeFileSync } from "node:fs";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { config } from "./config.js";
import { ddb } from "./ledger.js";
import { parseTriageVerdict, triageSystemPrompt, triageUserContent } from "./triage.js";
import { contractsFor } from "./triage-contracts.js";
import { attentionKey } from "./recent.js";
import { strandsRates } from "./strands-data.js";
import {
  extractJson, onlyAdmittedBy, renderTriageScores, scoreTriageModel,
  type LiveTruth, type TriageCall, type TriageModelRow,
} from "./triage-models-data.js";
import type { NewsItem } from "./types.js";

const arg = (flag: string, fallback: string) => {
  const i = process.argv.indexOf(`--${flag}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const DEFAULT_MODELS = [
  config.triageModel,
  "us.anthropic.claude-haiku-5-5",
  "us.openai.gpt-6-luna",
  "deepseek.v3.2",
  "openai.gpt-oss-120b-1:0",
].join(",");

const brt = new BedrockRuntimeClient({ region: config.region });

async function tapeItems(fromMs: number, toMs: number): Promise<NewsItem[]> {
  const out: NewsItem[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new ScanCommand({
        TableName: process.env.V2_TAPE_TABLE ?? "fin-quote-tape",
        FilterExpression: "begins_with(pk, :p) AND captured_at BETWEEN :a AND :b",
        ExpressionAttributeValues: { ":p": "EVENT#", ":a": new Date(fromMs).toISOString(), ":b": new Date(toMs).toISOString() },
        ProjectionExpression: "#i",
        ExpressionAttributeNames: { "#i": "item" }, // ITEM is a DynamoDB reserved word
        ExclusiveStartKey: startKey,
      }),
    );
    for (const row of (r.Items ?? []) as { item?: NewsItem }[]) if (row.item?.headline) out.push(row.item);
    startKey = r.LastEvaluatedKey;
  } while (startKey);
  return out.sort((a, b) => Date.parse(a.published_at) - Date.parse(b.published_at));
}

/** What this arm did with the event, from its own audit rows. */
async function liveTruth(newsId: string): Promise<LiveTruth> {
  const r = await ddb.send(
    new QueryCommand({
      TableName: config.table,
      KeyConditionExpression: "pk = :p AND begins_with(sk, :s)",
      ExpressionAttributeValues: { ":p": `NEWS#${newsId}`, ":s": "EVT#" },
    }),
  );
  let investigated = false;
  let traded = false;
  for (const row of (r.Items ?? []) as Array<{ stage?: string; payload?: { errored?: boolean; decisions?: Array<{ action?: string }> } }>) {
    if (row.stage !== "v2-decision" || row.payload?.errored) continue;
    investigated = true;
    if ((row.payload?.decisions ?? []).some((d) => d.action === "buy" || d.action === "sell")) traded = true;
  }
  return { investigated, traded };
}

async function triageWith(modelId: string, system: string, user: string): Promise<TriageCall | null> {
  const t0 = Date.now();
  try {
    const out = await brt.send(
      new ConverseCommand({
        modelId,
        system: [{ text: system }],
        messages: [{ role: "user", content: [{ text: user }] }],
        // Live triage allows 600; reasoning models spend from the same allowance, so give every model room.
        inferenceConfig: { maxTokens: 2000 },
      }),
    );
    const text = (out.output?.message?.content ?? []).map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join("");
    const j = extractJson(text);
    if (!j) return null;
    const v = parseTriageVerdict(j.json);
    if (!Number.isFinite(v.materiality)) return null;
    return {
      materiality: v.materiality,
      event_type: v.event_type,
      ...(j.lenient ? { lenient: true } : {}),
      ms: Date.now() - t0,
      inputTokens: out.usage?.inputTokens ?? 0,
      outputTokens: out.usage?.outputTokens ?? 0,
    };
  } catch (e) {
    if (!triageWith.warned.has(modelId)) {
      triageWith.warned.add(modelId);
      console.error(`[triage-models] ${modelId}: ${String(e).slice(0, 200)} (further errors for this model are counted, not printed)`);
    }
    return null;
  }
}
triageWith.warned = new Set<string>();

async function main(): Promise<void> {
  const models = [...new Set(arg("models", DEFAULT_MODELS).split(",").map((m) => m.trim()).filter(Boolean))];
  if (models.length < 2) throw new Error("--models needs at least two model ids; the first is the baseline");
  const rates = models.map((m) => strandsRates(m)); // throws on an unpriced model, before any spend
  const days = Number(arg("days", "3"));
  const endDaysAgo = Number(arg("end-days-ago", "1"));
  const max = Number(arg("max", "400"));
  const threshold = Number(arg("threshold", String(config.triageThreshold)));
  const toMs = Date.now() - endDaysAgo * 86_400_000;
  const fromMs = toMs - days * 86_400_000;

  let items = await tapeItems(fromMs, toMs);
  // One storm product per advisory cycle, as the worker's dedupe admits (same as triage-ab).
  const cycles = new Set<string>();
  items = items.filter((i) => {
    const a = attentionKey(i.headline, i.source_family);
    if (!a) return true;
    const k = `${a.subject}#${a.cycle ?? i.published_at.slice(0, 13)}`;
    if (cycles.has(k)) return false;
    cycles.add(k);
    return true;
  });
  items = items.slice(-max);
  console.log(
    `[triage-models] arm ${config.arm} (${config.universe}), ${items.length} items ` +
      `${new Date(fromMs).toISOString()} → ${new Date(toMs).toISOString()}, bar ${threshold}, models: ${models.join(", ")}`,
  );

  const system = triageSystemPrompt();
  const rows: TriageModelRow[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        const item = items[i];
        const contracts =
          config.triageContracts && config.universe === "prediction"
            ? await contractsFor(item, { asOfMs: Date.parse(item.published_at), timeoutMs: 180_000 })
            : undefined;
        const user = triageUserContent(item, [], [], contracts);
        const [live, ...calls] = await Promise.all([
          liveTruth(item.id).catch(() => undefined),
          ...models.map((m) => triageWith(m, system, user)),
        ]);
        rows.push({
          id: item.id, at: item.published_at, family: item.source_family, headline: item.headline,
          calls: Object.fromEntries(models.map((m, k) => [m, calls[k] as TriageCall | null])),
          ...(live ? { live: live as LiveTruth } : {}),
        });
        if (rows.length % 50 === 0) console.log(`[triage-models] ${rows.length}/${items.length}`);
      }
    }),
  );
  rows.sort((x, y) => x.at.localeCompare(y.at));

  const scores = models.map((m, k) => scoreTriageModel(rows, m, models[0], threshold, rates[k]));
  console.log(`\n${renderTriageScores(scores)}`);
  for (const m of models.slice(1)) {
    const extra = onlyAdmittedBy(rows, m, models[0], threshold);
    if (extra.length === 0) continue;
    console.log(`\nAdmitted by ${m} only (${extra.length}; unvalued — bench them):`);
    for (const r of extra.slice(0, 12)) {
      console.log(`  ${r.at.slice(5, 16)} ${r.calls[models[0]]!.materiality.toFixed(2)} → ${r.calls[m]!.materiality.toFixed(2)}  ${r.headline.slice(0, 100)}`);
    }
  }
  const file = `reports/triage-models-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify({ arm: config.arm, fromMs, toMs, threshold, models, scores, rows }, null, 1));
  console.log(`\nall verdicts → v2/${file}`);
}

// Entry point only: importing this module must not run it (pure parts live in triage-models-data.ts).
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
