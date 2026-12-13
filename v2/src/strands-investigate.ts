// SPDX-License-Identifier: MIT-0
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { config } from "./config.js";
import { buildFinTools } from "./tools.js";
import { investigatorSystem } from "./prompts.js";
import { putTranscript } from "./audit.js";
import { activeGuardrail } from "./guardrail-runtime.js";
import { investigationPrompt, type InvestigateOptions, type InvestigationResult } from "./investigate.js";
import { baseModelId, effortFields, strandsCostUsd, strandsRates, tokenCeiling, type StrandsUsage } from "./strands-data.js";
import type { NewsItem, TradeDecision } from "./types.js";

/**
 * BENCH ONLY. The same investigation as investigate.ts — same system prompt,
 * same user message, same `fin` tools — run by Strands Agents on any Bedrock
 * model instead of by the Agent SDK on Claude. See strands-data.ts for why.
 *
 * What is the same: investigatorSystem(), investigationPrompt(), and the tools,
 * which are listed from and called through the very MCP server the Agent SDK
 * mounts (so names, descriptions, JSON schemas and handlers are identical).
 * What differs, and is therefore part of what a `strands:` variant measures:
 * the loop itself (how tool errors are fed back, turn accounting), prompt
 * caching (Strands' default, not Claude Code's), tool names without the
 * `mcp__fin__` prefix, and the Bedrock guardrail, which here screens tool
 * output only (no request headers on the model call).
 *
 * The harness lives in v2/strands/ with its own node_modules (run `npm ci`
 * there once): adding @strands-agents/sdk to v2 itself moved the AWS SDK
 * versions the live workers run on.
 */

export interface StrandsTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (args: unknown) => Promise<string>;
}

interface HarnessResult {
  errored: boolean;
  error: string | null;
  stopReason: string | null;
  finalText: string;
  turns: number;
  toolCalls: number;
  usage: StrandsUsage;
  messages: unknown[];
}

type RunInvestigation = (input: {
  modelId: string;
  region: string;
  systemPrompt: string;
  prompt: string;
  tools: StrandsTool[];
  maxTurns: number;
  maxTotalTokens?: number;
  maxTokens?: number;
  additionalRequestFields?: Record<string, unknown>;
  timeoutMs?: number;
}) => Promise<HarnessResult>;

/** v2/strands/harness.mjs, from src/ (tsx) and from dist/ alike. */
export function harnessPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../strands/harness.mjs");
}

async function loadHarness(): Promise<RunInvestigation> {
  const p = harnessPath();
  if (!existsSync(path.join(path.dirname(p), "node_modules", "@strands-agents", "sdk"))) {
    throw new Error(`the Strands harness is not installed: run \`npm ci\` in ${path.dirname(p)}`);
  }
  const mod = (await import(pathToFileURL(p).href)) as { runInvestigation: RunInvestigation };
  return mod.runInvestigation;
}

/**
 * The `fin` tools as plain {name, description, inputSchema, call}, listed from
 * the in-process MCP server exactly as the Agent SDK runtime lists them. An MCP
 * error result (bad arguments, a throwing handler) comes back as its text, which
 * is what the model sees under the Agent SDK too.
 */
export async function mcpToolBridge(
  server: ReturnType<typeof buildFinTools>["server"],
): Promise<{ tools: StrandsTool[]; close: () => Promise<void> }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await (server as any).instance.connect(serverSide);
  const client = new Client({ name: "fin-strands-bridge", version: "0" });
  await client.connect(clientSide);
  const { tools: listed } = await client.listTools();
  const tools: StrandsTool[] = listed.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    inputSchema: t.inputSchema as Record<string, unknown>,
    call: async (args: unknown) => {
      const r = (await client.callTool({ name: t.name, arguments: (args ?? {}) as Record<string, unknown> })) as {
        content?: Array<{ type: string; text?: string }>;
      };
      return (r.content ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join("\n");
    },
  }));
  return { tools, close: () => client.close() };
}

export interface StrandsInvestigateOptions extends InvestigateOptions {
  modelId: string;
  /** Test seam: replaces the lazily loaded v2/strands/harness.mjs. */
  runFn?: RunInvestigation;
}

export async function investigateStrands(
  item: NewsItem,
  hypotheses: string[],
  search: ((query: string) => Promise<string>) | null,
  transcriptId: string,
  bookContext: string | undefined,
  opts: StrandsInvestigateOptions,
): Promise<InvestigationResult> {
  const rates = strandsRates(opts.modelId);
  // The Opus control keeps the live arm's effort; other vendors run their default unless the variant pins one.
  const effort = opts.effort ?? (baseModelId(opts.modelId).startsWith("anthropic.") ? config.effort : undefined);
  const extra = effortFields(opts.modelId, effort);
  const guardrail = activeGuardrail(opts.guardrail);
  const { server, holder } = buildFinTools({
    search,
    guardrail,
    newsId: item.id,
    source: { url: item.url, body_s3_uri: item.body_s3_uri },
    bench: opts.bench,
    ...(opts.toolOptions ?? {}),
  });
  const maxTurns = opts.maxTurns ?? config.maxTurns;
  const run = opts.runFn ?? (await loadHarness());
  const bridge = await mcpToolBridge(server);

  let res: HarnessResult;
  try {
    res = await run({
      modelId: opts.modelId,
      region: config.region,
      systemPrompt:
        opts.systemPrompt ??
        investigatorSystem({ dryRun: config.dryRun, worldModel: config.worldModel, universe: config.universe, futuresMaxPct: config.futuresMaxPct, fastDesk: config.fastDesk }),
      prompt: investigationPrompt(item, hypotheses, bookContext, opts),
      tools: bridge.tools,
      maxTurns,
      maxTotalTokens: tokenCeiling(config.maxBudgetPerRunUsd, rates),
      ...(extra ? { additionalRequestFields: extra } : {}),
    });
  } catch (e) {
    res = {
      errored: true,
      error: String(e),
      stopReason: null,
      finalText: "",
      turns: 0,
      toolCalls: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: [],
    };
  } finally {
    await bridge.close().catch(() => {});
  }
  if (res.errored) console.error(`[strands:${opts.modelId}] errored for ${item.id}: ${res.error ?? res.stopReason}`);

  const costUsd = strandsCostUsd(res.usage, rates);
  const transcriptUri = await putTranscript(transcriptId, [
    {
      harness: "strands",
      model: opts.modelId,
      effort: effort ?? null,
      stop_reason: res.stopReason,
      turns: res.turns,
      tool_calls: res.toolCalls,
      usage: res.usage,
      cost_usd: costUsd,
      error: res.error,
    },
    ...res.messages,
  ]).catch((e) => {
    console.error("[strands] transcript upload failed:", e);
    return null;
  });

  const decisions: TradeDecision[] =
    holder.decisions.length > 0
      ? holder.decisions
      : [
          {
            action: "hold",
            confidence: 0,
            // tool_calls=0 is the signature of a model that never used the tools at all.
            rationale: `no submit_decision call before the loop ended (strands, ${opts.modelId}, stop=${res.stopReason ?? "error"}, turns=${res.turns}, tool_calls=${res.toolCalls}); defaulting to hold`,
            evidence: [],
          },
        ];
  return {
    decisions,
    costUsd,
    numTurns: res.turns,
    degraded: search === null,
    transcriptUri,
    finalText: res.finalText,
    errored: res.errored,
  };
}
