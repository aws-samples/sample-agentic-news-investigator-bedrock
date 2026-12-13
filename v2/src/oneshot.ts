// SPDX-License-Identifier: MIT-0
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { config } from "./config.js";
import { contractsFor } from "./triage-contracts.js";
import { readSource } from "./source.js";
import { resolveAsOf } from "./quotes/asof.js";
import { quoteAsOf } from "./tape.js";
import { putTranscript } from "./audit.js";
import { strandsCostUsd, strandsRates } from "./strands-data.js";
import {
  ONESHOT_SYSTEM, mostMoved, oneshotUserMessage, parseEstimates, pickTrade,
  type Estimate, type PricedContract,
} from "./oneshot-data.js";
import type { InvestigationResult } from "./investigate.js";
import type { BookView } from "./tools.js";
import type { NewsItem, TradeDecision } from "./types.js";

/**
 * BENCH ONLY. The one-shot strategy's I/O (design and limits: oneshot-data.ts):
 * match open contracts to the item as of its own time, price them as of that
 * time, read the event's own article, ask one model once, size in code.
 */

const brt = new BedrockRuntimeClient({ region: config.region });
const ARTICLE_CHARS = 12_000;

export interface OneshotDeps {
  /** Test seams; the defaults are the real as-of readers and Bedrock. */
  contracts?: (item: NewsItem, asOfMs: number) => Promise<Array<{ symbol: string; title: string; closes?: string }>>;
  price?: (symbol: string, asOfMs: number) => Promise<{ bid: number; ask: number; liquidityUsd?: number } | null>;
  article?: (item: NewsItem) => Promise<string | null>;
  ask?: (modelId: string, system: string, user: string) => Promise<{ text: string; inputTokens: number; outputTokens: number }>;
  transcript?: (id: string, messages: unknown[]) => Promise<string | null>;
}

/**
 * V2_ONESHOT_CONTRACTS_FROM="<bench>#<variant>": price the contract another bench variant chose
 * for the same event (its traded or watched prediction contract), instead of matching by title.
 * Why: on the first one-shot bench (2026-11-22) the title matcher found nothing priceable for any
 * of 30 events — wrong contracts ("Trump … Iran" → NYC mayor), and no as-of quote for contracts
 * nobody had looked at. With the agent's contract as a given, the comparison isolates the one
 * question the variant exists for: is the probability any worse without the research?
 */
async function contractsFromBench(item: NewsItem, from: string): Promise<Array<{ symbol: string; title: string; closes?: string }>> {
  const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
  const { ddb } = await import("./ledger.js");
  const r = await ddb.send(
    new QueryCommand({
      TableName: config.table,
      KeyConditionExpression: "pk = :p AND begins_with(sk, :s)",
      ExpressionAttributeValues: { ":p": `BENCH#${from}#${item.id}`, ":s": "EVT#" },
    }),
  );
  const out = new Map<string, { symbol: string; title: string }>();
  for (const row of (r.Items ?? []) as Array<{ stage?: string; payload?: { decisions?: Array<{ symbol?: string; watch_symbol?: string }> } }>) {
    if (row.stage !== "bench-decision") continue;
    for (const d of row.payload?.decisions ?? []) {
      for (const sym of [d.symbol, d.watch_symbol]) {
        const m = sym ? /^(.+):(YES|NO)$/i.exec(sym) : null;
        if (!m) continue;
        // A Polymarket slug is its own title; a Kalshi ticker is all this path has.
        out.set(`${m[1]}:YES`, { symbol: `${m[1]}:YES`, title: m[1].replace(/-/g, " ") });
      }
    }
  }
  return [...out.values()];
}

async function priceAsOf(symbol: string, asOfMs: number): Promise<{ bid: number; ask: number; liquidityUsd?: number } | null> {
  const r = await resolveAsOf(symbol, "prediction", asOfMs, { tape: quoteAsOf });
  if (!r.ok || r.quote.resolved) return null;
  const q = r.quote;
  return { bid: q.bid ?? q.price, ask: q.ask ?? q.price, ...(q.liquidityUsd !== undefined ? { liquidityUsd: q.liquidityUsd } : {}) };
}

async function askBedrock(modelId: string, system: string, user: string) {
  const out = await brt.send(
    new ConverseCommand({
      modelId,
      system: [{ text: system }],
      messages: [{ role: "user", content: [{ text: user }] }],
      // Thinking models spend from this (config.triageThinkingHeadroom has the incident).
      inferenceConfig: { maxTokens: 6000 },
    }),
  );
  return {
    text: (out.output?.message?.content ?? []).map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join(""),
    inputTokens: out.usage?.inputTokens ?? 0,
    outputTokens: out.usage?.outputTokens ?? 0,
  };
}

function hold(rationale: string, confidence: number, watch?: string): TradeDecision[] {
  return [{ action: "hold", confidence, rationale, evidence: [], ...(watch ? { watch_symbol: watch, watch_kind: "prediction" as const } : {}) }];
}

export async function oneshotDecide(
  item: NewsItem,
  modelId: string,
  opts: { asOfMs: number; book?: BookView; transcriptId: string; bench?: boolean },
  deps: OneshotDeps = {},
): Promise<InvestigationResult> {
  const rates = strandsRates(modelId);
  const result = (decisions: TradeDecision[], costUsd: number, finalText: string, errored: boolean, transcriptUri: string | null): InvestigationResult => ({
    decisions, costUsd, numTurns: costUsd > 0 ? 1 : 0, degraded: true, transcriptUri, finalText, errored,
  });

  // 1. Which contracts could this item move? (As of the event: only contracts open then.)
  const from = process.env.V2_ONESHOT_CONTRACTS_FROM;
  const found = await (deps.contracts ??
    ((it, ms) => (from ? contractsFromBench(it, from) : contractsFor(it, { asOfMs: ms, timeoutMs: 60_000 }))))(item, opts.asOfMs);
  const priced: PricedContract[] = [];
  for (const c of found) {
    const p = await (deps.price ?? priceAsOf)(c.symbol, opts.asOfMs).catch(() => null);
    if (p) priced.push({ symbol: c.symbol, title: c.title, closes: c.closes, yesAsk: p.ask, yesBid: p.bid, liquidityUsd: p.liquidityUsd });
  }
  if (priced.length === 0) {
    // Not a view: confidence 0 reads as an abstention in bench/consensus.ts.
    return result(hold(`one-shot: no open contract with an as-of price matches this item (${found.length} matched by title)`, 0), 0, "", false, null);
  }

  // 2. The article, once.
  const article = await (deps.article ?? (async (it) => {
    const s = await readSource(it, { bench: opts.bench });
    return "error" in s ? null : s.text.slice(0, ARTICLE_CHARS);
  }))(item).catch(() => null);

  // 3. One closed question per contract.
  const user = oneshotUserMessage(item, article, priced);
  let reply: { text: string; inputTokens: number; outputTokens: number };
  try {
    reply = await (deps.ask ?? askBedrock)(modelId, ONESHOT_SYSTEM, user);
  } catch (e) {
    console.error(`[oneshot:${modelId}] errored for ${item.id}: ${String(e).slice(0, 200)}`);
    return result(hold("one-shot: the model call failed", 0), 0, "", true, null);
  }
  const costUsd = strandsCostUsd(reply, rates);
  const transcriptUri = await (deps.transcript ?? putTranscript)(opts.transcriptId, [
    { harness: "oneshot", model: modelId, cost_usd: costUsd, usage: { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens } },
    { role: "system", text: ONESHOT_SYSTEM },
    { role: "user", text: user },
    { role: "assistant", text: reply.text },
  ]).catch(() => null);
  let estimates: Estimate[];
  try {
    estimates = parseEstimates(reply.text, priced.map((c) => c.symbol));
  } catch {
    return result(hold("one-shot: the reply was not the JSON asked for", 0), costUsd, reply.text, true, transcriptUri);
  }

  // 4. Code sizes it: the desk's own rule, not the model's.
  const portfolio = await opts.book?.getPortfolio().catch(() => null);
  const positions = (await opts.book?.listPositions().catch(() => [])) ?? [];
  const equityUsd = (portfolio?.cash ?? 100_000) + positions.reduce((s, p) => s + Math.abs(p.qty) * p.avg_cost, 0);
  const pick = pickTrade(estimates, priced, {
    equityUsd,
    minEdge: 0.05,
    kellyFraction: 0.25,
    maxPositionFrac: Math.min(config.mandate.maxPositionPct, 0.06), // the 6% per-decision exposure guard v5/v6 run live (V2_MAX_NEW_EXPOSURE_PCT)
    maxBookFrac: 0.25,
    minNotionalUsd: 100,
  });
  if (!pick) {
    const watch = mostMoved(estimates, priced);
    return result(
      hold(`one-shot: no contract with an edge of 5 points or more among ${priced.length} priced (largest move ${((watch?.move ?? 0) * 100).toFixed(1)} points)`, 0.6, watch?.symbol),
      costUsd, reply.text, false, transcriptUri,
    );
  }
  const decision: TradeDecision = {
    action: "buy",
    symbol: pick.symbol,
    kind: "prediction",
    notional_usd: pick.notionalUsd,
    confidence: pick.fairProbability,
    rationale: `one-shot (${modelId}): "${pick.title}" — fair ${pick.fairProbability.toFixed(2)} vs price ${pick.price.toFixed(2)}, edge ${(pick.edge * 100).toFixed(1)} points. ${pick.note}`,
    evidence: [item.headline],
    limit_price: Math.min(0.99, pick.price + pick.edge / 2),
    fair_probability: pick.fairProbability,
    exit_by: new Date(opts.asOfMs + 24 * 3_600_000).toISOString(),
  };
  return result([decision], costUsd, reply.text, false, transcriptUri);
}
