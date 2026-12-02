import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { completeStructuredWithOpenRouter, type StructuredCompletionRuntime } from "./structuredCompletion";
import { buildAnthropicStructuredRequest, readAnthropicToolCall, type AnthropicDirectRuntime } from "./anthropicStructured";
import { supportsServerSideFallback } from "../anthropic-types";

type Reply =
  | { call: unknown; model?: string }
  | { text: string; stop?: "end_turn" | "max_tokens" }
  | { refusal: string | null }
  | { throws: Error };

function message(reply: Exclude<Reply, { throws: Error }>, model: string): Anthropic.Beta.BetaMessage {
  const base = { id: "msg_1", type: "message", role: "assistant", model, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 7 } };
  if ("call" in reply) {
    return { ...base, model: reply.model ?? model, stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "submit", input: reply.call }] } as unknown as Anthropic.Beta.BetaMessage;
  }
  if ("refusal" in reply) {
    return { ...base, stop_reason: "refusal", stop_details: { type: "refusal", category: reply.refusal }, content: [] } as unknown as Anthropic.Beta.BetaMessage;
  }
  return { ...base, stop_reason: reply.stop ?? "end_turn", content: reply.text ? [{ type: "text", text: reply.text }] : [] } as unknown as Anthropic.Beta.BetaMessage;
}

/** A direct runtime whose client answers each call from the list, in order. */
function scripted(replies: Reply[], model = "claude-sonnet-5-5") {
  const requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const runtime: AnthropicDirectRuntime = {
    model,
    client: { beta: { messages: { create: async (request) => {
      requests.push(request);
      const reply = replies.shift();
      if (!reply) throw new Error("scripted client ran out of replies");
      if ("throws" in reply) throw reply.throws;
      return message(reply, model);
    } } } },
  };
  return { anthropic: async () => runtime, requests };
}

const neverOpenRouter: StructuredCompletionRuntime = async () => {
  throw new Error("OpenRouter must not be called when Anthropic is active");
};

const input = {
  timeoutMs: 1_000,
  systemPrompt: "Classify.",
  userPrompt: "Hello",
  maxOutputTokens: 100,
  jsonSchema: { type: "object", required: ["category"], properties: { category: { type: "string" } } },
  schemaName: "submit",
};
const noSleep = async () => {};

describe("completeStructuredWithOpenRouter on a direct Anthropic key", () => {
  test("asks Claude for one tool call with auto tool choice and returns its input as JSON", async () => {
    const { anthropic, requests } = scripted([{ call: { category: "a" } }]);
    const result = await completeStructuredWithOpenRouter(input, { anthropic, runtime: neverOpenRouter, sleep: noSleep });
    const request = requests[0]!;
    assert.deepEqual(request.tool_choice, { type: "auto" });
    assert.equal(request.tools?.[0] && "name" in request.tools[0] ? request.tools[0].name : null, "submit");
    assert.equal(request.thinking, undefined);
    assert.match(String(request.system), /calling the submit function/);
    assert.equal(result.text, '{"category":"a"}');
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-sonnet-5-5");
    assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 7 });
  });

  test("reports the model that answered when a server-side fallback stepped in", async () => {
    const { anthropic } = scripted([{ call: { category: "a" }, model: "claude-sonnet-5" }]);
    const result = await completeStructuredWithOpenRouter(input, { anthropic, sleep: noSleep });
    assert.equal(result.model, "claude-sonnet-5");
  });

  test("a refusal fails at once, with its category, and is not retried", async () => {
    const { anthropic, requests } = scripted([{ refusal: "cyber" }, { call: { category: "a" } }]);
    await assert.rejects(
      completeStructuredWithOpenRouter(input, { anthropic, sleep: noSleep }),
      /Claude declined this request \(cyber\)/,
    );
    assert.equal(requests.length, 1);
  });

  test("running out of tokens doubles the budget for the next attempt", async () => {
    const { anthropic, requests } = scripted([{ text: "", stop: "max_tokens" }, { call: { category: "a" } }]);
    const result = await completeStructuredWithOpenRouter(input, { anthropic, sleep: noSleep });
    assert.equal(result.attempts, 2);
    assert.equal(requests[1]!.max_tokens, requests[0]!.max_tokens * 2);
  });

  test("prose instead of a call, or arguments the caller rejects, are retried", async () => {
    const { anthropic } = scripted([{ text: "It is category a." }, { call: { category: 1 } }, { call: { category: "a" } }]);
    const result = await completeStructuredWithOpenRouter({
      ...input,
      accept: (text) => { if (typeof JSON.parse(text).category !== "string") throw new Error("category must be text"); },
    }, { anthropic, sleep: noSleep });
    assert.equal(result.attempts, 3);
  });

  test("a rate limit is retried, a bad key is not", async () => {
    const rateLimited = Object.assign(new Error("rate limited"), { status: 429 });
    const first = scripted([{ throws: rateLimited }, { call: { category: "a" } }]);
    assert.equal((await completeStructuredWithOpenRouter(input, { anthropic: first.anthropic, sleep: noSleep })).attempts, 2);

    const badKey = Object.assign(new Error("invalid x-api-key"), { status: 401 });
    const second = scripted([{ throws: badKey }, { call: { category: "a" } }]);
    await assert.rejects(completeStructuredWithOpenRouter(input, { anthropic: second.anthropic, sleep: noSleep }), /invalid x-api-key/);
    assert.equal(second.requests.length, 1);
  });

  test("a call with OpenRouter plugins stays on OpenRouter", async () => {
    let anthropicAsked = false;
    const openRouter: StructuredCompletionRuntime = async () => ({
      selection: { provider: "minimax", modelId: "minimax/minimax-m3" },
      provider: { only: ["minimax"] },
      client: { chat: { completions: { create: async () => ({
        choices: [{ message: { tool_calls: [{ type: "function", function: { name: "submit", arguments: '{"category":"a"}' } }] } }],
      }) } } },
    });
    const result = await completeStructuredWithOpenRouter(
      { ...input, plugins: [{ id: "web" }] },
      { runtime: openRouter, anthropic: async () => { anthropicAsked = true; return null; }, sleep: noSleep },
    );
    assert.equal(anthropicAsked, false);
    assert.equal(result.provider, "minimax");
  });

  test("no direct setup means OpenRouter answers", async () => {
    const openRouter: StructuredCompletionRuntime = async () => ({
      selection: { provider: "minimax", modelId: "minimax/minimax-m3" },
      provider: { only: ["minimax"] },
      client: { chat: { completions: { create: async () => ({
        choices: [{ message: { tool_calls: [{ type: "function", function: { name: "submit", arguments: '{"category":"a"}' } }] } }],
      }) } } },
    });
    const result = await completeStructuredWithOpenRouter(input, { runtime: openRouter, anthropic: async () => null, sleep: noSleep });
    assert.equal(result.provider, "minimax");
  });
});

describe("buildAnthropicStructuredRequest", () => {
  const base = {
    system: "s",
    userPrompt: "u",
    maxOutputTokens: 6000,
    schemaName: "submit",
    schemaDescription: "Submit it.",
    jsonSchema: { type: "object", properties: {} },
  };

  test("gives thinking headroom over a small output budget", () => {
    assert.equal(buildAnthropicStructuredRequest({ ...base, model: "claude-sonnet-5-5" }).max_tokens, 16_000);
    assert.equal(buildAnthropicStructuredRequest({ ...base, model: "claude-sonnet-5-5", maxOutputTokens: 32_000 }).max_tokens, 32_000);
  });

  test("asks for the server-side fallback only on models that accept it", () => {
    const sonnet = buildAnthropicStructuredRequest({ ...base, model: "claude-sonnet-5-5" });
    assert.equal(sonnet.fallbacks, "default");
    assert.deepEqual(sonnet.betas, ["server-side-fallback-2026-07-01"]);
    const haiku = buildAnthropicStructuredRequest({ ...base, model: "claude-haiku-5-5" });
    assert.equal(haiku.fallbacks, undefined);
    assert.equal(haiku.betas, undefined);
  });

  test("fallback support by model", () => {
    for (const id of ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2"]) assert.equal(supportsServerSideFallback(id), true, id);
    for (const id of ["claude-haiku-5-5", "claude-sonnet-5", "claude-opus-4-8", "claude-haiku-4-5"]) assert.equal(supportsServerSideFallback(id), false, id);
  });
});

describe("readAnthropicToolCall", () => {
  test("ignores a call to another tool", () => {
    const response = {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "t", name: "other", input: {} }],
    } as unknown as Anthropic.Beta.BetaMessage;
    assert.deepEqual(readAnthropicToolCall(response, "submit"), { kind: "empty" });
  });
});
