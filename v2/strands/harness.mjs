// SPDX-License-Identifier: MIT-0
// Bench-only: one bounded investigation on any Bedrock model through Strands Agents.
//
// Plain ESM on purpose (no build step) and its own package on purpose: installing
// @strands-agents/sdk into v2/ moved 33 production packages in v2/package-lock.json
// (AWS SDK core, credential providers) that the live workers run on. v2 loads this
// file lazily by path (src/strands-investigate.ts) and only for `strands:` bench
// variants, so a deployed worker never needs it.
//
// The harness knows nothing about fin: v2 hands it the system prompt, the user
// prompt and the tools (name, description, JSON schema, call) it listed from the
// same in-process MCP server the Agent SDK investigator uses — so every model sees
// the same tool names, descriptions and schemas.
import { Agent, BedrockModel, FunctionTool } from "@strands-agents/sdk";

/**
 * @param {{
 *   modelId: string,
 *   region: string,
 *   systemPrompt: string,
 *   prompt: string,
 *   tools: Array<{ name: string, description: string, inputSchema: object, call: (args: unknown) => Promise<string> }>,
 *   maxTurns: number,
 *   maxTotalTokens?: number,
 *   maxTokens?: number,
 *   additionalRequestFields?: object,
 *   timeoutMs?: number,
 * }} input
 */
export async function runInvestigation(input) {
  let toolCalls = 0;
  const tools = input.tools.map(
    (t) =>
      new FunctionTool({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        callback: async (args) => {
          toolCalls++;
          return await t.call(args ?? {});
        },
      }),
  );
  const model = new BedrockModel({
    region: input.region,
    modelId: input.modelId,
    // Explicit: the SDK default is the model's maximum (128k) and "is subject to
    // change"; Bedrock also reserves it against the tokens-per-minute quota.
    // Thinking spends from this, so not too small either.
    maxTokens: input.maxTokens ?? 32000,
    ...(input.additionalRequestFields ? { additionalRequestFields: input.additionalRequestFields } : {}),
  });
  const agent = new Agent({ model, tools, systemPrompt: input.systemPrompt, printer: false });

  let errored = false;
  let error = null;
  let result = null;
  try {
    result = await agent.invoke(input.prompt, {
      limits: {
        turns: input.maxTurns,
        ...(input.maxTotalTokens ? { totalTokens: input.maxTotalTokens } : {}),
      },
      cancelSignal: AbortSignal.timeout(input.timeoutMs ?? 15 * 60_000),
    });
  } catch (e) {
    errored = true;
    error = String(e?.stack ?? e);
  }

  const stopReason = result?.stopReason ?? null;
  // A run that was cut off by the provider is not a decision; a turn/token limit is
  // (the Agent SDK investigator also returns whatever was submitted before maxTurns).
  if (stopReason === "cancelled" || stopReason === "contentFiltered" || stopReason === "guardrailIntervened") {
    errored = true;
  }
  const usage = result?.metrics?.accumulatedUsage ?? {};
  let finalText = "";
  for (const block of result?.lastMessage?.content ?? []) {
    if (block.type === "textBlock") finalText += block.text;
  }
  return {
    errored,
    error,
    stopReason,
    finalText,
    turns: result?.metrics?.cycleCount ?? 0,
    toolCalls,
    usage: {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
      cacheWriteInputTokens: usage.cacheWriteInputTokens ?? 0,
    },
    messages: JSON.parse(JSON.stringify(agent.messages)),
  };
}
