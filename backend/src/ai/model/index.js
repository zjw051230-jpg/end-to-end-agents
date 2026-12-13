const { createModelClient, createScriptedProvider } = require("./modelClient");
const { createOpenAICompatibleProvider } = require("./openaiCompatibleProvider");
const { chatCompletion } = require("./openaiCompatibleClient");
const {
  normalizeAssistantMessage,
  encodeToolResultMessage,
  stripThinkTags,
  sanitizeForPublicTrace,
} = require("./messageCodec");
const { withRetry, isRetryableError } = require("./retryPolicy");

module.exports = {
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
};
