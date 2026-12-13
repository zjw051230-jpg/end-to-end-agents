function truncateObservation(value, maxChars = 12000) {
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new TypeError("maxChars must be a non-negative integer");
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  }
  if (text.length <= maxChars) return text;
  if (maxChars === 0) return "";
  const suffix = "… [truncated]";
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`.slice(0, maxChars);
}

function maskAgedToolMessages(messages, { keepRecentTurns = 6, maxAgedChars = 400 } = {}) {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  if (!Number.isInteger(keepRecentTurns) || keepRecentTurns < 0
    || !Number.isInteger(maxAgedChars) || maxAgedChars < 0) {
    throw new TypeError("turn and character budgets must be non-negative integers");
  }
  const assistantIndexes = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === "assistant") assistantIndexes.push(index);
  }
  const recentStart = assistantIndexes.length <= keepRecentTurns
    ? 0
    : assistantIndexes[assistantIndexes.length - keepRecentTurns];
  const recentCallIds = new Set();
  for (let index = recentStart; index < messages.length; index += 1) {
    for (const toolCall of messages[index]?.tool_calls || []) {
      if (toolCall?.id) recentCallIds.add(toolCall.id);
    }
  }

  return messages.map((message, index) => {
    if (!message || typeof message !== "object") return message;
    const copy = { ...message };
    if (message.role !== "tool") return copy;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const isRecent = index >= recentStart || recentCallIds.has(message.tool_call_id);
    if (!isRecent && content.length > maxAgedChars) {
      const pointer = `[Aged result; call=${String(message.tool_call_id || "unknown").slice(0, 80)}; chars=${content.length}]`;
      copy.content = pointer.slice(0, maxAgedChars);
    }
    return copy;
  });
}

function compactObservationHistory(messages, {
  keepRecentTurns = 6,
  maxAgedChars = 400,
  maxTotalHistoryChars = 48000,
} = {}) {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  for (const [name, value] of Object.entries({ keepRecentTurns, maxAgedChars, maxTotalHistoryChars })) {
    if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`);
  }

  const assistantIndexes = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === "assistant") assistantIndexes.push(index);
  }
  const recentStart = recentTurnStart(messages.length, assistantIndexes, keepRecentTurns);
  const originals = new Map();
  const output = messages.slice();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || message.role !== "tool" || index >= recentStart) continue;
    const content = contentText(message.content);
    if (content.length <= maxAgedChars) continue;
    const compacted = compactToolContent(message, content, maxAgedChars);
    if (compacted.length >= content.length || compacted === content) continue;
    originals.set(index, content);
    output[index] = { ...message, content: compacted };
  }

  // Recent batches can themselves exceed the history budget. Compact every tool
  // response in place, including recent ones, while retaining all call messages
  // and their ordered response IDs.
  const toolIndexes = messages.map((message, index) => message?.role === "tool" ? index : -1).filter((index) => index >= 0)
    .sort((left, right) => contentText(output[right].content).length - contentText(output[left].content).length);
  for (const index of toolIndexes) {
    if (historyChars(output) <= maxTotalHistoryChars) break;
    const message = messages[index];
    const originalContent = originals.get(index) ?? contentText(message.content);
    if (!originals.has(index)) originals.set(index, originalContent);
    const compacted = compactToolContent(message, originalContent, 0);
    if (compacted.length < contentText(output[index].content).length) output[index] = { ...message, content: compacted };
  }

  let compactedCount = 0;
  let savedChars = 0;
  for (const [index, originalContent] of originals) {
    const finalContent = contentText(output[index].content);
    if (finalContent === originalContent) continue;
    compactedCount += 1;
    savedChars += originalContent.length - finalContent.length;
  }
  const totalChars = historyChars(output);
  return { messages: output, compactedCount, savedChars, overBudget: totalChars > maxTotalHistoryChars, totalChars, maxTotalHistoryChars };
}

function recentTurnStart(messageCount, assistantIndexes, keepRecentTurns) {
  if (assistantIndexes.length === 0 || assistantIndexes.length <= keepRecentTurns) return 0;
  if (keepRecentTurns === 0) return messageCount;
  return assistantIndexes[assistantIndexes.length - keepRecentTurns];
}

function contentText(content) {
  if (typeof content === "string") return content;
  try { return JSON.stringify(content ?? ""); } catch { return String(content); }
}

function toolMessageChars(messages) {
  return messages.reduce((total, message) => total + (message?.role === "tool" ? contentText(message.content).length : 0), 0);
}

function historyChars(messages) {
  return messages.reduce((total, message) => total + contentText(message?.content).length
    + (Array.isArray(message?.tool_calls) ? JSON.stringify(message.tool_calls).length : 0), 0);
}

function compactToolContent(message, originalContent, previewLimit) {
  const data = parseToolContent(originalContent);
  const pointer = { compacted: true };
  const tool = message.name || data?.tool || message.tool;
  if (tool !== undefined) pointer.tool = tool;
  for (const key of ["relativePath", "contentHash", "newHash", "ok", "errorCode", "failureReason"]) {
    if (data && Object.prototype.hasOwnProperty.call(data, key)) pointer[key] = data[key];
    else if (Object.prototype.hasOwnProperty.call(message, key)) pointer[key] = message[key];
  }
  pointer.originalChars = originalContent.length;
  const preview = toolPreview(data, originalContent);
  let previewChars = Math.min(preview.length, previewLimit);
  let compacted;
  do {
    pointer.preview = preview.slice(0, previewChars);
    compacted = JSON.stringify(pointer);
    if (compacted.length < originalContent.length || previewChars === 0) break;
    previewChars = Math.max(0, previewChars - Math.max(1, compacted.length - originalContent.length + 1));
  } while (true);
  return compacted;
}

function parseToolContent(content) {
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toolPreview(data, originalContent) {
  if (data) {
    for (const key of ["content", "preview", "output", "text", "message"]) {
      if (typeof data[key] === "string") return data[key];
    }
  }
  return originalContent;
}

module.exports = { truncateObservation, maskAgedToolMessages, compactObservationHistory };
