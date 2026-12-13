// SPDX-License-Identifier: MIT-0
/**
 * Pure helpers for the bench-only Strands harness (strands-investigate.ts,
 * v2/strands/harness.mjs): variant-name parsing, per-model token rates, cost,
 * and the provider-specific reasoning-effort request field. No AWS clients and
 * no SDK imports, so strategy.ts and tests can use it freely.
 *
 * Why a second harness at all: the Agent SDK investigator only runs Claude
 * models. To ask "does a cheaper / different-vendor model reach the same
 * decisions?" the same investigation has to run on any Bedrock model, and the
 * control has to be Opus on THIS harness too — otherwise a gap between Opus on
 * the Agent SDK and another model on Strands is model and loop confounded.
 */

export interface StrandsVariantSpec {
  /** Bedrock model or inference-profile id, e.g. `us.openai.gpt-6.2-sol`, `deepseek.v3.2`. */
  modelId: string;
  /** Reasoning effort, when the variant pins one (`@high`). */
  effort?: string;
  /** Free tag (`~b`) so the same model can run twice in one bench: the self-agreement baseline. */
  tag?: string;
}

export const STRANDS_PREFIX = "strands:";

/**
 * `strands:<modelId>[@effort][~tag]`, e.g. `strands:us.anthropic.claude-opus-5-5@high~b`.
 * Returns null for a name that is not a strands variant; throws on a malformed one.
 */
export function parseStrandsVariant(name: string): StrandsVariantSpec | null {
  if (!name.startsWith(STRANDS_PREFIX)) return null;
  let rest = name.slice(STRANDS_PREFIX.length);
  let tag: string | undefined;
  let effort: string | undefined;
  const t = rest.indexOf("~");
  if (t >= 0) {
    tag = rest.slice(t + 1);
    rest = rest.slice(0, t);
    if (!tag) throw new Error(`strands variant "${name}": empty tag after ~`);
  }
  const e = rest.indexOf("@");
  if (e >= 0) {
    effort = rest.slice(e + 1);
    rest = rest.slice(0, e);
    if (!/^(low|medium|high|xhigh|max)$/.test(effort)) {
      throw new Error(`strands variant "${name}": effort must be low|medium|high|xhigh|max`);
    }
  }
  if (!rest) throw new Error(`strands variant "${name}": missing model id`);
  return { modelId: rest, ...(effort ? { effort } : {}), ...(tag ? { tag } : {}) };
}

/** `us.` / `global.` / `eu.` / `apac.` inference-profile prefixes do not change the model. */
export function baseModelId(modelId: string): string {
  return modelId.replace(/^(us|eu|apac|global|us-gov)\./, "");
}

export interface TokenRates {
  inputPerMTok: number;
  outputPerMTok: number;
}

/**
 * USD per million tokens, standard on-demand, us-east-1. Sources, 2026-11-22:
 *  - anthropic.claude-opus-5-5: config.masterRates (what the live arm is costed at).
 *  - deepseek.v3.2, xai.grok-4.7, moonshotai.kimi-k3, openai.gpt-oss-120b: the AWS
 *    Pricing API (service AmazonBedrock, standard usage types).
 *  - openai.gpt-6.2-sol / -astra: NOT in the Pricing API yet (launched 2026-11-17);
 *    these are OpenAI's first-party list prices, so Bedrock may differ slightly.
 * A model that is not here must be priced through V2_STRANDS_RATES — an unpriced
 * model would run with no budget stop, so construction throws instead.
 */
export const STRANDS_RATES: Record<string, TokenRates> = {
  "anthropic.claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20 },
  "deepseek.v3.2": { inputPerMTok: 0.62, outputPerMTok: 1.85 },
  "xai.grok-4.7": { inputPerMTok: 2.2, outputPerMTok: 6.6 },
  "moonshotai.kimi-k3": { inputPerMTok: 3.3, outputPerMTok: 16.5 },
  "openai.gpt-oss-120b-1:0": { inputPerMTok: 0.15, outputPerMTok: 0.6 },
  "openai.gpt-6.2-sol": { inputPerMTok: 2, outputPerMTok: 10 },
  "openai.gpt-6.2-astra": { inputPerMTok: 8, outputPerMTok: 40 },
  // Amazon Ergo 1.0: AWS Pricing API 2026-12-02, us-east-1 standard (global profile: $1.00 / $3.00).
  "amazon.ergo-1.0": { inputPerMTok: 1.1, outputPerMTok: 3.3 },
  // Small models, for the triage comparison (triage-models.ts). Pricing API: gpt-oss-20b,
  // qwen3-32b, nova-micro, ministral, nemotron. First-party list prices (not in the
  // Pricing API): Haiku 4.5 ($1/$5), Haiku 5.5 and GPT-6 Luna ($0.10/$0.50 under 100K prompt tokens).
  "anthropic.claude-haiku-4-5-20251001-v1:0": { inputPerMTok: 1, outputPerMTok: 5 },
  "anthropic.claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  "openai.gpt-6-luna": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  "openai.gpt-oss-20b-1:0": { inputPerMTok: 0.07, outputPerMTok: 0.3 },
  "qwen.qwen3-32b-v1:0": { inputPerMTok: 0.15, outputPerMTok: 0.6 },
  "amazon.nova-micro-v1:0": { inputPerMTok: 0.035, outputPerMTok: 0.14 },
  "mistral.ministral-3-14b-instruct": { inputPerMTok: 0.2, outputPerMTok: 0.2 },
  "nvidia.nemotron-super-3-120b": { inputPerMTok: 0.15, outputPerMTok: 0.65 },
};

/**
 * Rates for a model: V2_STRANDS_RATES (`{"<model id>": [inputPerMTok, outputPerMTok]}`,
 * keyed with or without the geo prefix) wins over the built-in table. Throws when unknown.
 */
export function strandsRates(modelId: string, env: NodeJS.ProcessEnv = process.env): TokenRates {
  const base = baseModelId(modelId);
  if (env.V2_STRANDS_RATES) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.V2_STRANDS_RATES);
    } catch {
      throw new Error('V2_STRANDS_RATES is not JSON; expected {"<model id>": [inputPerMTok, outputPerMTok]}');
    }
    const o = (parsed ?? {}) as Record<string, unknown>;
    const hit = o[modelId] ?? o[base];
    if (Array.isArray(hit) && hit.length === 2 && hit.every((x) => typeof x === "number" && x >= 0)) {
      return { inputPerMTok: hit[0] as number, outputPerMTok: hit[1] as number };
    }
    if (hit !== undefined) throw new Error(`V2_STRANDS_RATES["${modelId}"] must be [inputPerMTok, outputPerMTok]`);
  }
  const known = STRANDS_RATES[base];
  if (known) return known;
  throw new Error(
    `no token rates for "${modelId}": add it to STRANDS_RATES (strands-data.ts) or pass ` +
      `V2_STRANDS_RATES='{"${base}": [inputPerMTok, outputPerMTok]}' — an unpriced model would run with no budget stop`,
  );
}

export interface StrandsUsage {
  /** Uncached input tokens (Bedrock Converse reports cache reads and writes separately). */
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

/**
 * Cost of one run. Cache writes at 1.25× and reads at 0.1× the input rate — the
 * same multipliers budget.estimateCostUsd uses for the Agent SDK run, so the two
 * harnesses are costed alike (an upper bound for vendors that discount reads less).
 */
export function strandsCostUsd(u: StrandsUsage, r: TokenRates): number {
  return (
    ((u.inputTokens + (u.cacheWriteInputTokens ?? 0) * 1.25 + (u.cacheReadInputTokens ?? 0) * 0.1) * r.inputPerMTok +
      u.outputTokens * r.outputPerMTok) /
    1e6
  );
}

/**
 * The Converse `additionalModelRequestFields` that pins reasoning effort, by
 * vendor. Both shapes were accepted live on 2026-11-22 (Opus 5.5 and GPT-6.2 Sol;
 * `reasoning_effort` is rejected by Bedrock for OpenAI models). Other vendors
 * have no verified field: returns undefined and the model's default applies, so a
 * pinned effort on them is refused rather than silently ignored.
 */
export function effortFields(modelId: string, effort: string | undefined): Record<string, unknown> | undefined {
  if (!effort) return undefined;
  const base = baseModelId(modelId);
  if (base.startsWith("anthropic.")) return { output_config: { effort } };
  if (base.startsWith("openai.gpt-") && !base.startsWith("openai.gpt-oss")) return { reasoning: { effort } };
  throw new Error(`no verified reasoning-effort field for "${modelId}"; drop the @${effort} suffix`);
}

/**
 * A token ceiling for the whole run that stands in for the Agent SDK's
 * maxBudgetUsd (Strands limits are in tokens, not dollars): the budget spent
 * entirely at the input rate. Approximate — output tokens cost more, so an
 * output-heavy run can overshoot the dollar figure — and checked before each
 * turn; maxTurns and the bench's per-variant budget are the real bounds.
 */
export function tokenCeiling(budgetUsd: number, r: TokenRates): number {
  return Math.max(50_000, Math.floor((budgetUsd / Math.max(r.inputPerMTok, 0.01)) * 1e6));
}
