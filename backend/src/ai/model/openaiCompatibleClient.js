const { createOpenAICompatibleProvider } = require("./openaiCompatibleProvider");

async function chatCompletion({ ark, llm, messages, temperature = 0.2, fetchImpl } = {}) {
  const selectedConfig = [llm, ark].find((candidate) => (
    candidate?.apiKey && candidate?.model && candidate?.baseUrl
  )) || llm || ark || {};
  const configured = Boolean(selectedConfig.apiKey && selectedConfig.model && selectedConfig.baseUrl);
  if (!configured) {
    return {
      configured: false,
      content: ark || !llm
        ? "ARK_API_KEY or ARK_MODEL is not configured."
        : "LLM_API_KEY, LLM_MODEL, or LLM_BASE_URL is not configured.",
      usage: null,
      latencyMs: 0,
    };
  }

  const provider = createOpenAICompatibleProvider({
    apiKey: selectedConfig.apiKey,
    model: selectedConfig.model,
    baseUrl: selectedConfig.baseUrl,
    fetchImpl,
    maxRetries: 0,
    providerName: selectedConfig.provider || "openai-compatible",
  });
  const turn = await provider.completeTurn({ messages, temperature });
  return {
    configured: turn.configured,
    content: turn.assistantMessage?.content ?? "",
    usage: turn.rawUsage ?? turn.usage,
    latencyMs: turn.latencyMs,
  };
}

module.exports = { chatCompletion };
