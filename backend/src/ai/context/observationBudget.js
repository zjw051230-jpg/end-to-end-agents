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

module.exports = { truncateObservation, maskAgedToolMessages };
