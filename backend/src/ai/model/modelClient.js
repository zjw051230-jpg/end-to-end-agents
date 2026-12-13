const { createOpenAICompatibleProvider } = require("./openaiCompatibleProvider");

function isCallerAbort(error, signal) {
  return Boolean(signal?.aborted)
    || error?.code === "MODEL_ABORTED"
    || error?.name === "AbortError";
}

function createModelClient({ config, provider, fallbackProvider, onModelEvent } = {}) {
  const providerConfig = config?.llm || config?.ark || {};
  const primaryProvider = provider || createOpenAICompatibleProvider({
    apiKey: providerConfig.apiKey,
    model: providerConfig.model,
    baseUrl: providerConfig.baseUrl,
    providerName: providerConfig.provider || "openai-compatible",
  });

  return {
    provider: primaryProvider,
    fallbackProvider,
    async completeTurn(request) {
      try {
        return await primaryProvider.completeTurn(request);
      } catch (error) {
        if (!fallbackProvider || isCallerAbort(error, request?.signal)) throw error;
        try {
          await Promise.resolve().then(() => onModelEvent?.({
            type: "model.fallback",
            fromModel: primaryProvider.model || "",
            toModel: fallbackProvider.model || "",
            reason: error?.message || String(error),
          }));
        } catch {
          // Observability handlers must not prevent the configured fallback from running.
        }
        if (request?.signal?.aborted) {
          const abortError = new Error("The operation was aborted.");
          abortError.name = "AbortError";
          abortError.code = "MODEL_ABORTED";
          throw abortError;
        }
        const turn = await fallbackProvider.completeTurn(request);
        return { ...turn, fallbackUsed: true };
      }
    },
  };
}

function createScriptedProvider(turns, { model = "scripted-mock", providerName = "scripted" } = {}) {
  const scriptedTurns = Array.isArray(turns) ? turns : [];
  const requests = [];
  let index = 0;
  return {
    model,
    providerName,
    requests,
    async completeTurn(request) {
      requests.push(request);
      if (index >= scriptedTurns.length) {
        throw new Error(`Scripted provider exhausted after ${scriptedTurns.length} turn(s).`);
      }
      const currentIndex = index++;
      const scriptedTurn = scriptedTurns[currentIndex];
      return typeof scriptedTurn === "function"
        ? scriptedTurn(request, currentIndex)
        : scriptedTurn;
    },
  };
}

module.exports = { createModelClient, createScriptedProvider };
