import { describe, expect, it, vi } from "vitest";
const {
  createModelClient,
  createScriptedProvider,
  createOpenAICompatibleProvider,
  chatCompletion,
  normalizeAssistantMessage,
  encodeToolResultMessage,
  stripThinkTags,
  sanitizeForPublicTrace,
  withRetry,
  isRetryableError,
} = require("./index");

function makeResponse(payload, { status = 200, statusText = "OK", headers = {} } = {}) {
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: { get: (key) => normalizedHeaders[String(key).toLowerCase()] ?? null },
    json: async () => payload,
  };
}

function providerWith(fetchImpl, overrides = {}) {
  return createOpenAICompatibleProvider({
    apiKey: "test-key",
    model: "MiniMax-M4",
    baseUrl: "https://model.example/v1/",
    fetchImpl,
    ...overrides,
  });
}

describe("OpenAI-compatible model provider", () => {
  it("serializes native tools and defaults tool_choice to auto", async () => {
    let requestOptions;
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }];
    const provider = providerWith(async (url, options) => {
      requestOptions = { url, ...options };
      return makeResponse({ choices: [{ message: { role: "assistant", content: "done" } }] });
    });

    const turn = await provider.completeTurn({
      messages: [{ role: "user", content: "look this up" }],
      tools,
    });

    expect(requestOptions.url).toBe("https://model.example/v1/chat/completions");
    expect(requestOptions.method).toBe("POST");
    expect(requestOptions.headers.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(requestOptions.body)).toEqual({
      model: "MiniMax-M4",
      messages: [{ role: "user", content: "look this up" }],
      temperature: 0.1,
      tools,
      tool_choice: "auto",
    });
    expect(turn).toMatchObject({ configured: true, provider: "openai-compatible", finishReason: "stop" });
  });

  it("normalizes null assistant content with tool calls and JSON arguments", () => {
    expect(normalizeAssistantMessage({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call-1", function: { name: "lookup", arguments: { query: "x" } } }],
    })).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "call-1",
        type: "function",
        function: { name: "lookup", arguments: '{"query":"x"}' },
      }],
    });
    expect(normalizeAssistantMessage({ content: "simple" })).toEqual({ role: "assistant", content: "simple" });
  });

  it("echoes MiniMax reasoning protocol across multiple tool-calling rounds", async () => {
    const requestBodies = [];
    const payloads = [
      {
        model: "MiniMax-M4",
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "private reasoning round one",
            tool_calls: [
              { id: "call-a", type: "function", function: { name: "lookup_a", arguments: '{"id":"a"}' } },
              { id: "call-b", type: "function", function: { name: "lookup_b", arguments: '{"id":"b"}' } },
            ],
          },
        }],
      },
      {
        model: "MiniMax-M4",
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call-c", type: "function", function: { name: "combine", arguments: "{}" } }],
          },
        }],
      },
      {
        model: "MiniMax-M4",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "<think>hidden</think>Finished." } }],
      },
    ];
    const provider = providerWith(async (_url, options) => {
      requestBodies.push(JSON.parse(options.body));
      return makeResponse(payloads.shift());
    });
    const messages = [{ role: "user", content: "combine two records" }];

    const firstTurn = await provider.completeTurn({ messages, tools: [{ type: "function" }] });
    messages.push(firstTurn.assistantMessage);
    messages.push(encodeToolResultMessage({ toolCallId: "call-a", name: "lookup_a", result: { value: 1 } }));
    messages.push(encodeToolResultMessage({ toolCallId: "call-b", name: "lookup_b", result: { value: 2 } }));

    const secondTurn = await provider.completeTurn({ messages, tools: [{ type: "function" }] });
    messages.push(secondTurn.assistantMessage);
    messages.push(encodeToolResultMessage({ toolCallId: "call-c", name: "combine", result: "combined" }));

    const thirdTurn = await provider.completeTurn({ messages });

    expect(requestBodies[1].messages[1]).toMatchObject({
      role: "assistant",
      content: null,
      reasoning_content: "private reasoning round one",
    });
    expect(requestBodies[1].messages.slice(2).map((message) => message.tool_call_id)).toEqual(["call-a", "call-b"]);
    expect(requestBodies[2].messages[4]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call-c" }],
    });
    expect(requestBodies[2].messages[4]).not.toHaveProperty("reasoning_content");
    expect(requestBodies[2].messages[5]).toMatchObject({ role: "tool", tool_call_id: "call-c", content: "combined" });
    expect(thirdTurn.assistantMessage.content).toBe("<think>hidden</think>Finished.");
  });

  it("keeps protocol messages intact while removing reasoning from public traces", () => {
    const assistantMessage = normalizeAssistantMessage({
      content: "<think>hidden thought</think>Visible answer.",
      reasoning_content: "raw reasoning payload",
      tool_calls: [{ id: "call-1", function: { name: "lookup", arguments: "{}" } }],
    });
    const original = JSON.stringify(assistantMessage);
    const trace = sanitizeForPublicTrace({
      provider: "minimax",
      model: "MiniMax-M4",
      finishReason: "tool_calls",
      assistantMessage,
      usage: { promptTokens: 7 },
      latencyMs: 12,
      retryCount: 1,
    });

    expect(trace).toEqual({
      provider: "minimax",
      model: "MiniMax-M4",
      finishReason: "tool_calls",
      content: "Visible answer.",
      toolCalls: [{ id: "call-1", name: "lookup", arguments: "{}" }],
      hasReasoning: true,
      usage: { promptTokens: 7 },
      latencyMs: 12,
      retryCount: 1,
    });
    expect(JSON.stringify(trace)).not.toContain("raw reasoning payload");
    expect(JSON.stringify(trace)).not.toContain("hidden thought");
    expect(JSON.stringify(assistantMessage)).toBe(original);
    expect(stripThinkTags("before <think>remove me</think> after")).toBe("before  after");
  });

  it("redacts incomplete reasoning from public traces", () => {
    const assistantMessage = normalizeAssistantMessage({
      content: "Visible <THINK>outer <think>nested</think> still hidden",
      tool_calls: [{ id: "call-1", function: { name: "lookup", arguments: '{"q":"<think>secret' } }],
    });
    const privateProtocol = JSON.stringify(assistantMessage);
    const trace = sanitizeForPublicTrace({ assistantMessage });

    expect(trace.content).toBe("Visible");
    expect(trace.toolCalls[0].arguments).toBe('{"q":"');
    expect(JSON.stringify(assistantMessage)).toBe(privateProtocol);
    expect(stripThinkTags("a <think>x <think>y</think> z</think> b")).toBe("a  b");
  });

  it("rejects invalid and duplicate provider tool-call IDs", () => {
    for (const toolCalls of [
      [{ function: { name: "a", arguments: "{}" } }],
      [{ id: "  ", function: { name: "a", arguments: "{}" } }],
      [
        { id: "same", function: { name: "a", arguments: "{}" } },
        { id: "same", function: { name: "b", arguments: "{}" } },
      ],
    ]) {
      expect(() => normalizeAssistantMessage({ content: null, tool_calls: toolCalls }))
        .toThrow(expect.objectContaining({ code: "INVALID_TOOL_CALL_ID" }));
    }
  });

  it("aborts during a pending retry callback", async () => {
    const controller = new AbortController();
    let calls = 0;
    let signalCallbackStarted;
    const callbackStarted = new Promise((resolve) => { signalCallbackStarted = resolve; });
    const pending = withRetry(async () => {
      calls += 1;
      throw Object.assign(new Error("busy"), { status: 503 });
    }, {
      maxRetries: 1,
      signal: controller.signal,
      onRetry: () => {
        signalCallbackStarted();
        return new Promise(() => {});
      },
    });

    await callbackStarted;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "MODEL_ABORTED" });
    expect(calls).toBe(1);
  });

  it("falls back on a malformed primary response", async () => {
    const primary = providerWith(async () => makeResponse({ choices: [] }), { maxRetries: 0 });
    const fallback = createScriptedProvider([{
      configured: true,
      assistantMessage: { role: "assistant", content: "backup" },
    }], { model: "backup" });
    const client = createModelClient({ provider: primary, fallbackProvider: fallback });

    await expect(primary.completeTurn({ messages: [] })).rejects.toMatchObject({ code: "INVALID_MODEL_RESPONSE" });
    const turn = await client.completeTurn({ messages: [] });
    expect(turn).toMatchObject({ fallbackUsed: true, assistantMessage: { content: "backup" } });
  });

  it("handles cancellation and observer rejection during fallback", async () => {
    const primary = { completeTurn: async () => { throw new Error("primary failed"); } };
    const fallback = { completeTurn: vi.fn(async () => ({ assistantMessage: { content: "backup" } })) };
    const rejectingObserver = createModelClient({
      provider: primary,
      fallbackProvider: fallback,
      onModelEvent: async () => { throw new Error("observer failed"); },
    });
    await expect(rejectingObserver.completeTurn({})).resolves.toMatchObject({ fallbackUsed: true });

    const controller = new AbortController();
    const cancellingClient = createModelClient({
      provider: primary,
      fallbackProvider: fallback,
      onModelEvent: async () => { controller.abort(); },
    });
    await expect(cancellingClient.completeTurn({ signal: controller.signal }))
      .rejects.toMatchObject({ code: "MODEL_ABORTED" });
    expect(fallback.completeTurn).toHaveBeenCalledOnce();
  });

  it.each([429, 503])("retries HTTP %i and returns its retry count", async (status) => {
    let calls = 0;
    const sleepImpl = vi.fn(async () => {});
    const provider = providerWith(async () => {
      calls += 1;
      if (calls === 1) return makeResponse({ error: { message: "please retry" } }, { status });
      return makeResponse({ choices: [{ message: { content: "recovered" } }] });
    }, { sleepImpl });

    const turn = await provider.completeTurn({ messages: [] });
    expect(turn.assistantMessage.content).toBe("recovered");
    expect(turn.retryCount).toBe(1);
    expect(calls).toBe(2);
    expect(sleepImpl).toHaveBeenCalledOnce();
  });

  it.each([400, 401, 402])("does not retry HTTP %i", async (status) => {
    let calls = 0;
    const provider = providerWith(async () => {
      calls += 1;
      return makeResponse({ error: { message: "rejected" } }, { status });
    }, { sleepImpl: async () => {} });

    await expect(provider.completeTurn({ messages: [] })).rejects.toMatchObject({ status });
    expect(calls).toBe(1);
  });

  it("classifies rate limits and fails hard quota errors without retries", async () => {
    let calls = 0;
    const rateLimit = providerWith(async () => { calls++; return makeResponse({ error: { message: "rate limit" } }, { status: 429 }); }, { sleepImpl: async () => {} });
    await expect(rateLimit.completeTurn({ messages: [] })).rejects.toMatchObject({ status: 429, code: "MODEL_RATE_LIMITED" });
    calls = 0;
    const quota = providerWith(async () => { calls++; return makeResponse({ error: { code: 2056, message: "已达到 Token Plan 用量上限" } }, { status: 429 }); }, { sleepImpl: async () => {} });
    await expect(quota.completeTurn({ messages: [] })).rejects.toMatchObject({ status: 429, code: "MODEL_RATE_LIMITED" });
    expect(calls).toBe(1);
  });

  it("honors Retry-After on retry and recognizes transient errors", async () => {
    let calls = 0;
    const sleeps = [];
    const provider = providerWith(async () => {
      calls += 1;
      if (calls === 1) return makeResponse({ error: { message: "busy" } }, { status: 429, headers: { "Retry-After": "1.5" } });
      return makeResponse({ choices: [{ message: { content: "ok" } }] });
    }, { sleepImpl: async (ms) => sleeps.push(ms) });

    const turn = await provider.completeTurn({ messages: [] });
    expect(turn.retryCount).toBe(1);
    expect(sleeps).toEqual([1500]);
    expect(isRetryableError(Object.assign(new Error("connection reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error("caller cancelled"), { name: "AbortError" }))).toBe(false);
  });

  it("distinguishes request timeout from caller abort without retrying either test request", async () => {
    const neverSettles = (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason || new Error("aborted")), { once: true });
    });
    const timeoutProvider = providerWith(neverSettles, { maxRetries: 0 });
    await expect(timeoutProvider.completeTurn({ messages: [], timeoutMs: 5 })).rejects.toMatchObject({ code: "MODEL_TIMEOUT" });

    const controller = new AbortController();
    const callerProvider = providerWith(neverSettles, { maxRetries: 2, sleepImpl: async () => {} });
    const pending = callerProvider.completeTurn({ messages: [], signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toMatchObject({ code: "MODEL_ABORTED" });
  });

  it("falls back after a primary failure and emits an explicit event", async () => {
    const events = [];
    const primary = {
      model: "primary-model",
      completeTurn: async () => { throw new Error("primary unavailable"); },
    };
    const fallback = createScriptedProvider([{ configured: true, model: "backup-model", assistantMessage: { role: "assistant", content: "backup" } }], {
      model: "backup-model",
      providerName: "backup",
    });
    const client = createModelClient({ provider: primary, fallbackProvider: fallback, onModelEvent: (event) => events.push(event) });

    const turn = await client.completeTurn({ messages: [] });
    expect(turn).toMatchObject({ fallbackUsed: true, assistantMessage: { content: "backup" } });
    expect(events).toEqual([{
      type: "model.fallback",
      fromModel: "primary-model",
      toModel: "backup-model",
      reason: "primary unavailable",
    }]);
  });

  it("uses scripted providers without credentials and records requests", async () => {
    const scripted = createScriptedProvider([
      (request, index) => ({ configured: true, model: "scripted-mock", assistantMessage: { role: "assistant", content: `${index}:${request.messages.length}` } }),
    ]);
    const client = createModelClient({ config: { llm: { apiKey: "", model: "", baseUrl: "" } }, provider: scripted });
    const turn = await client.completeTurn({ messages: [{ role: "user", content: "hello" }] });

    expect(turn.assistantMessage.content).toBe("0:1");
    expect(scripted.requests).toHaveLength(1);
    await expect(scripted.completeTurn({ messages: [] })).rejects.toThrow("exhausted");
    expect(scripted.requests).toHaveLength(2);
  });

  it("keeps chatCompletion response shape for unconfigured and configured callers", async () => {
    const unconfiguredFetch = vi.fn();
    await expect(chatCompletion({ ark: {}, messages: [], fetchImpl: unconfiguredFetch })).resolves.toEqual({
      configured: false,
      content: "ARK_API_KEY or ARK_MODEL is not configured.",
      usage: null,
      latencyMs: 0,
    });
    expect(unconfiguredFetch).not.toHaveBeenCalled();

    const configured = await chatCompletion({
      ark: { apiKey: "key", model: "model", baseUrl: "https://model.example/v1" },
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: async () => makeResponse({
        choices: [{ message: { content: "hello" } }],
        usage: {
          prompt_tokens: 4,
          completion_tokens: 2,
          total_tokens: 6,
          prompt_tokens_details: { cached_tokens: 1 },
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      }),
    });
    expect(configured).toEqual({
      configured: true,
      content: "hello",
      usage: {
        prompt_tokens: 4,
        completion_tokens: 2,
        total_tokens: 6,
        prompt_tokens_details: { cached_tokens: 1 },
        completion_tokens_details: { reasoning_tokens: 1 },
      },
      latencyMs: expect.any(Number),
    });
  });

  it("preserves legacy raw usage", async () => {
    const rawUsage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, vendor_counter: 8 };
    const fetchImpl = async () => makeResponse({
      choices: [{ message: { content: "hello" } }],
      usage: rawUsage,
    });
    const legacy = await chatCompletion({
      llm: { apiKey: "key", model: "model", baseUrl: "https://model.example/v1" },
      messages: [],
      fetchImpl,
    });
    const native = await providerWith(fetchImpl).completeTurn({ messages: [] });

    expect(legacy.usage).toEqual(rawUsage);
    expect(native.usage).toEqual({
      promptTokens: 4,
      completionTokens: 2,
      totalTokens: 6,
      cachedTokens: 0,
      reasoningTokens: 0,
    });
  });
});

describe("model retry policy and message codec", () => {
  it("computes capped exponential backoff and honors abortable retry flow", async () => {
    const delays = [];
    let calls = 0;
    const result = await withRetry(async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("busy"), { status: 503 });
      return "done";
    }, {
      maxRetries: 3,
      baseDelayMs: 10,
      maxDelayMs: 15,
      sleepImpl: async (ms) => delays.push(ms),
    });

    expect(result).toEqual({ value: "done", retryCount: 2 });
    expect(delays).toEqual([10, 15]);
  });

  it("validates tool result IDs and normalizes token usage without double counting", () => {
    expect(() => encodeToolResultMessage({ toolCallId: " ", result: "x" })).toThrow("toolCallId");
    expect(encodeToolResultMessage({ toolCallId: "call-1", name: "lookup", result: { ok: true } })).toEqual({
      role: "tool",
      tool_call_id: "call-1",
      name: "lookup",
      content: '{"ok":true}',
    });
    expect(require("./messageCodec").normalizeUsage({
      prompt_tokens: 3,
      completion_tokens: 4,
      total_tokens: 7,
      prompt_tokens_details: { cached_tokens: 1 },
      completion_tokens_details: { reasoning_tokens: 2 },
    })).toEqual({ promptTokens: 3, completionTokens: 4, totalTokens: 7, cachedTokens: 1, reasoningTokens: 2 });
    expect(require("./messageCodec").normalizeUsage(null)).toBeNull();
  });
});
