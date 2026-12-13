function summarizeVerificationFailure(receipt, { maxChars = 2400 } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new TypeError("maxChars must be a non-negative integer");
  const source = receipt && typeof receipt === "object" ? receipt : {};
  const summary = {
    profileId: source.profileId || null,
    exitCode: Number.isInteger(source.exitCode) ? source.exitCode : null,
    failureReason: source.failureReason || null,
    testsExecuted: count(source.testsExecuted),
    testsPassed: count(source.testsPassed),
    testsFailed: count(source.testsFailed),
    testsSkipped: count(source.testsSkipped),
    failingLines: [...new Set([
      ...highSignalLines(source.stdoutTail),
      ...highSignalLines(source.stderrTail),
    ])].slice(-8),
  };
  while (JSON.stringify(summary).length > maxChars && summary.failingLines.length) summary.failingLines.shift();
  while (JSON.stringify(summary).length > maxChars && summary.failureReason) summary.failureReason = summary.failureReason.slice(0, Math.max(0, summary.failureReason.length - 40));
  while (JSON.stringify(summary).length > maxChars && summary.profileId) summary.profileId = summary.profileId.slice(0, Math.max(0, summary.profileId.length - 20));
  while (JSON.stringify(summary).length > maxChars && summary.failureReason) summary.failureReason = summary.failureReason.slice(0, -1);
  return summary;
}

function highSignalLines(value) {
  const lines = String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const selected = lines.filter((line) => /(?:not ok\b|\bFAIL(?:ED)?\b|AssertionError|Error:|expected\b|actual\b|✖|×)/i.test(line));
  const source = selected.length ? selected : lines.slice(-4);
  return source.map((line) => line.slice(-360));
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

module.exports = { summarizeVerificationFailure };
