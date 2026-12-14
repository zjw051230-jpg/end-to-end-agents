const { withRetry } = require("./retryPolicy");
const { normalizeAssistantMessage, normalizeUsage } = require("./messageCodec");

function createModelError(message, code, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function parseRetryAfter(response) {
  const value = response?.headers?.get?.("Retry-After");
  if (value == null || !String(value).trim()) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function createOpenAICompatibleProvider({
  apiKey,
  model,
  baseUrl,
  fetchImpl = globalThis.fetch,
  defaultTimeoutMs = 120000,
  maxRetries = 2,
  sleepImpl,
  providerName = "openai-compatible",
} = {}) {
  async function completeTurn({
    messages,
    tools,
    toolChoice,
    temperature = 0.1,
    maxTokens,
    signal,
    timeoutMs,
    onRetry,
  } = {}) {
    if (!apiKey || !model || !baseUrl) {
      return {
        configured: false,
        provider: providerName,
        model: model || "",
        finishReason: "unconfigured",
        assistantMessage: {
          role: "assistant",
          content: "LLM_API_KEY, LLM_MODEL, or LLM_BASE_URL is not configured.",
        },
        usage: null,
        latencyMs: 0,
        retryCount: 0,
      };
    }

    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");

    const body = { model, messages, temperature };
    const hasTools = Array.isArray(tools) && tools.length > 0;
    if (hasTools) body.tools = tools;
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    else if (hasTools) body.tool_choice = "auto";
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const startedAt = Date.now();
    const effectiveTimeoutMs = timeoutMs ?? defaultTimeoutMs;
    const { value: payload, retryCount } = await withRetry(async () => {
      if (signal?.aborted) throw createModelError("Model request was aborted by the caller.", "MODEL_ABORTED", signal.reason);

      const controller = new AbortController();
      let timeoutHandle;
      let abortKind = null;
      let onCallerAbort;
      let rejectAbort;
      const abortPromise = new Promise((_, reject) => {
        rejectAbort = reject;
      });
      const abortRequest = (kind, error) => {
        if (abortKind) return;
        abortKind = kind;
        controller.abort(error);
        rejectAbort(error);
      };

      if (signal) {
        onCallerAbort = () => abortRequest(
          "caller",
          createModelError("Model request was aborted by the caller.", "MODEL_ABORTED", signal.reason),
        );
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      if (Number.isFinite(Number(effectiveTimeoutMs)) && Number(effectiveTimeoutMs) >= 0) {
        timeoutHandle = setTimeout(() => abortRequest(
          "timeout",
          createModelError(`Model request timed out after ${Number(effectiveTimeoutMs)} ms.`, "MODEL_TIMEOUT"),
        ), Number(effectiveTimeoutMs));
      }

      try {
        const requestPromise = (async () => {
          const response = await fetchImpl(`${String(baseUrl).replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });

          let responsePayload = null;
          let invalidJson = false;
          try {
            responsePayload = await response.json();
          } catch {
            invalidJson = true;
          }

          if (!response.ok) {
            const details = responsePayload?.error?.message || response.statusText || `HTTP ${response.status}`;
            const error = new Error(`Model request failed (${response.status}): ${details}`);
            error.status = response.status;
            const providerCode = String(responsePayload?.error?.code ?? "");
            const rateLimit = response.status === 429 || /rate.?limit|token plan|quota/i.test(`${providerCode} ${details}`) || providerCode === "2056";
            if (rateLimit) error.code = "MODEL_RATE_LIMITED";
            else error.code = responsePayload?.error?.code;
            if (rateLimit && /^(2056|insufficient_quota|quota_exceeded|billing_hard_limit_reached)$/i.test(providerCode) || /token plan|quota.*(?:limit|exceed)|insufficient.?quota|billing.?hard.?limit|已达到.*用量上限/i.test(`${providerCode} ${details}`)) error.retryable = false;
            error.retryAfterMs = parseRetryAfter(response);
            error.message = redact(error.message, apiKey);
            throw error;
          }
          if (invalidJson || !responsePayload || !Array.isArray(responsePayload.choices)
            || !responsePayload.choices[0]?.message || typeof responsePayload.choices[0].message !== "object"
            || Array.isArray(responsePayload.choices[0].message)) {
            const error = createModelError("Model returned an invalid response.", "INVALID_MODEL_RESPONSE");
            throw error;
          }
          return responsePayload;
        })();
        return await Promise.race([requestPromise, abortPromise]);
      } catch (error) {
        if (abortKind === "caller" || signal?.aborted) {
          throw createModelError("Model request was aborted by the caller.", "MODEL_ABORTED", signal?.reason || error);
        }
        if (abortKind === "timeout") {
          throw createModelError(`Model request timed out after ${Number(effectiveTimeoutMs)} ms.`, "MODEL_TIMEOUT", error);
        }
        throw error;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal && onCallerAbort) signal.removeEventListener("abort", onCallerAbort);
      }
    }, { maxRetries, sleepImpl, signal, onRetry: async (info) => {
      if (info?.error?.retryable === false || info?.error?.permanent === true) throw info.error;
      return onRetry?.(info);
    } });

    const choice = payload?.choices?.[0];
    return {
      configured: true,
      provider: providerName,
      model: payload?.model || model,
      assistantMessage: normalizeAssistantMessage(choice?.message),
      finishReason: choice?.finish_reason || "stop",
      usage: normalizeUsage(payload?.usage),
      rawUsage: payload?.usage ?? null,
      latencyMs: Date.now() - startedAt,
      retryCount,
    };
  }

  return { providerName, model, completeTurn };
}

function redact(message, apiKey) {
  return String(message).split(String(apiKey || "\u0000")).join("[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").replace(/\bsk-[A-Za-z0-9_-]+\b/g, "[REDACTED]");
}

module.exports = { createOpenAICompatibleProvider };
