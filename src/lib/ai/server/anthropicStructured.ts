import "server-only";

import type Anthropic from "@anthropic-ai/sdk";
import { supportsServerSideFallback } from "../anthropic-types";
import { createAnthropicClient, getActiveAnthropicDirect } from "../anthropicSettings";

/**
 * The direct-Anthropic half of structuredCompletion.ts: how one structured
 * request is written for the Messages API and how its answer is read. The
 * retry loop, prompts and tracing stay in structuredCompletion.ts, shared
 * with OpenRouter, so both paths judge an attempt the same way.
 *
 * The answer is one tool call with `tool_choice: "auto"`, exactly as the
 * OpenRouter path asks for it: current models (Opus 5.5, Sonnet 5.5) reject a
 * forced tool choice, and this is the request Claude already answered when it
 * was reached through OpenRouter. `thinking` is left out: current models then
 * think adaptively, older ones do not, and neither rejects the request.
 */

export const ANTHROPIC_PROVIDER_LABEL = "anthropic";

/** Thinking spends output tokens before the call, so a small budget gets headroom. */
const MIN_MAX_TOKENS = 16_000;
/** Adaptive thinking makes a call slower than through a non-thinking model. */
const MIN_TIMEOUT_MS = 90_000;

/** The slice of the SDK client used here; tests substitute a fake. */
export type AnthropicStructuredClient = {
  beta: {
    messages: {
      create: (
        request: Anthropic.Beta.MessageCreateParamsNonStreaming,
        options: { signal?: AbortSignal },
      ) => Promise<Anthropic.Beta.BetaMessage>;
    };
  };
};

export type AnthropicDirectRuntime = { client: AnthropicStructuredClient; model: string };

/** The organization's direct Anthropic setup, or null to use OpenRouter. */
export async function getAnthropicDirectRuntime(timeoutMs: number): Promise<AnthropicDirectRuntime | null> {
  const active = await getActiveAnthropicDirect();
  if (!active) return null;
  return {
    client: createAnthropicClient(active.apiKey, Math.max(timeoutMs, MIN_TIMEOUT_MS)),
    model: active.model,
  };
}

export function buildAnthropicStructuredRequest(input: {
  model: string;
  system: string;
  userPrompt: string;
  maxOutputTokens: number;
  schemaName: string;
  schemaDescription: string;
  jsonSchema: Record<string, unknown>;
}): Anthropic.Beta.MessageCreateParamsNonStreaming {
  const fallback = supportsServerSideFallback(input.model);
  return {
    model: input.model,
    max_tokens: Math.max(input.maxOutputTokens, MIN_MAX_TOKENS),
    system: input.system,
    messages: [{ role: "user", content: input.userPrompt }],
    tools: [{
      name: input.schemaName,
      description: input.schemaDescription,
      input_schema: { type: "object", ...input.jsonSchema } as Anthropic.Beta.BetaTool.InputSchema,
    }],
    tool_choice: { type: "auto" },
    // On a safety decline the API reruns the request on a model it picks for
    // that category, inside the same call (Anthropic's recommended default).
    ...(fallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
  };
}

export type AnthropicToolCallReading =
  | { kind: "call"; text: string }
  | { kind: "refusal"; category: string | null }
  | { kind: "length" }
  | { kind: "prose" }
  | { kind: "empty" };

/** What one Messages API answer amounts to for a structured request. */
export function readAnthropicToolCall(response: Anthropic.Beta.BetaMessage, schemaName: string): AnthropicToolCallReading {
  // A decline arrives as HTTP 200, so it is checked before the content.
  if (response.stop_reason === "refusal") {
    const details = (response as { stop_details?: { category?: string | null } | null }).stop_details;
    return { kind: "refusal", category: details?.category ?? null };
  }
  const call = response.content.find(
    (block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use" && block.name === schemaName,
  );
  if (call) return { kind: "call", text: JSON.stringify(call.input ?? null) };
  if (response.stop_reason === "max_tokens") return { kind: "length" };
  const prose = response.content.some((block) => block.type === "text" && block.text.trim());
  return prose ? { kind: "prose" } : { kind: "empty" };
}
