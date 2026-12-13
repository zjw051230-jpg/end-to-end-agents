function normalizeToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls)) return [];
  const ids = new Set();
  return rawToolCalls.map((rawCall) => {
    const fn = rawCall?.function || {};
    const id = rawCall?.id;
    if (typeof id !== "string" || !id.trim() || ids.has(id)) {
      const error = new Error("Provider returned a missing, empty, or duplicate tool-call ID.");
      error.code = "INVALID_TOOL_CALL_ID";
      throw error;
    }
    ids.add(id);
    const rawArguments = fn.arguments;
    return {
      id,
      type: "function",
      function: {
        name: fn.name ?? "",
        arguments: typeof rawArguments === "string"
          ? rawArguments
          : JSON.stringify(rawArguments ?? {}),
      },
    };
  });
}

function normalizeAssistantMessage(rawMessage) {
  const message = {
    role: "assistant",
    content: rawMessage?.content === undefined ? null : rawMessage.content,
  };
  const toolCalls = normalizeToolCalls(rawMessage?.tool_calls);
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (typeof rawMessage?.reasoning_content === "string" && rawMessage.reasoning_content.length > 0) {
    message.reasoning_content = rawMessage.reasoning_content;
  }
  return message;
}

function encodeToolResultMessage({ toolCallId, name, result }) {
  if (typeof toolCallId !== "string" || !toolCallId.trim()) {
    throw new TypeError("toolCallId must be a non-empty string.");
  }
  return {
    role: "tool",
    tool_call_id: toolCallId,
    ...(name ? { name } : {}),
    content: typeof result === "string" ? result : JSON.stringify(result),
  };
}

function stripThinkTags(text) {
  const input = String(text ?? "");
  const tagPattern = /<\s*(\/?)\s*think\s*>/gi;
  let depth = 0;
  let cursor = 0;
  let output = "";
  let match;
  while ((match = tagPattern.exec(input)) !== null) {
    if (depth === 0) output += input.slice(cursor, match.index);
    if (match[1]) depth = Math.max(0, depth - 1);
    else depth += 1;
    cursor = tagPattern.lastIndex;
  }
  if (depth === 0) output += input.slice(cursor);
  return output.trim();
}

function normalizeUsage(rawUsage) {
  if (!rawUsage) return null;
  return {
    promptTokens: rawUsage.prompt_tokens ?? 0,
    completionTokens: rawUsage.completion_tokens ?? 0,
    totalTokens: rawUsage.total_tokens ?? 0,
    cachedTokens: rawUsage.prompt_tokens_details?.cached_tokens ?? 0,
    reasoningTokens: rawUsage.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

function sanitizeForPublicTrace(turn = {}) {
  const assistantMessage = turn.assistantMessage || {};
  return {
    provider: turn.provider,
    model: turn.model,
    finishReason: turn.finishReason,
    content: stripThinkTags(assistantMessage.content || ""),
    toolCalls: (assistantMessage.tool_calls || []).map((toolCall) => ({
      id: toolCall.id,
      name: toolCall.function?.name,
      arguments: stripThinkTags(toolCall.function?.arguments || ""),
    })),
    hasReasoning: Boolean(assistantMessage.reasoning_content),
    usage: turn.usage || null,
    latencyMs: turn.latencyMs || 0,
    retryCount: turn.retryCount || 0,
  };
}

module.exports = {
  normalizeToolCalls,
  normalizeAssistantMessage,
  encodeToolResultMessage,
  stripThinkTags,
  normalizeUsage,
  sanitizeForPublicTrace,
};
