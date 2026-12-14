function summarizeVerificationFailure(receipt, { maxChars = 2400 } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new TypeError("maxChars must be a non-negative integer");
  const source = receipt && typeof receipt === "object" ? receipt : {};
  const log = `${String(source.stdoutTail || "")}\n${String(source.stderrTail || "")}`;
  const summary = {
    profileId: source.profileId || null,
    exitCode: Number.isInteger(source.exitCode) ? source.exitCode : null,
    failureReason: source.failureReason || null,
    testsExecuted: count(source.testsExecuted),
    testsPassed: count(source.testsPassed),
    testsFailed: count(source.testsFailed),
    testsSkipped: count(source.testsSkipped),
    failingLines: [...new Set(highSignalLines(log))].slice(-8),
    failingTests: extractDistinct(log, [/^\s*✖\s+(.+)$/gm, /^\s*×\s+(.+)$/gm, /^\s*not ok\s+\d+\s+-\s+(.+)$/gm, /^\s*FAIL\s+(.+)$/gm], 6),
    locations: extractLocations(log),
    assertions: extractAssertions(log),
  };
  const trimLists = ["failingLines", "assertions", "locations", "failingTests"];
  while (JSON.stringify(summary).length > maxChars && trimLists.some((key) => summary[key].length)) {
    for (const key of trimLists) if (summary[key].length) { summary[key].pop(); break; }
  }
  for (const key of ["failureReason", "profileId"]) {
    while (JSON.stringify(summary).length > maxChars && summary[key]) summary[key] = summary[key].slice(0, -1) || null;
  }
  if (JSON.stringify(summary).length > maxChars) {
    for (const key of ["failureReason", "profileId"]) summary[key] = null;
  }
  return JSON.stringify(summary).length <= maxChars ? summary : {};
}

function extractDistinct(log, patterns, limit) {
  const values = [];
  for (const pattern of patterns) for (const match of log.matchAll(pattern)) {
    const value = clean(match[1]);
    if (value && !values.includes(value)) values.push(value);
    if (values.length >= limit) return values;
  }
  return values;
}

function extractLocations(log) {
  const values = [];
  const pattern = /(?:\(([^()\n]+?):(\d+):\d+\)|(?:^|\s)((?:\.\.\/|\.\/|[\w.-]+\/)[^\s():]+\.(?:[cm]?[jt]sx?|json|py|go|rs)):(\d+)(?::\d+)?)/gm;
  for (const match of log.matchAll(pattern)) {
    const file = (match[1] || match[3] || "").replace(/\\/g, "/").replace(/^.*?\/(backend\/|src\/)/, "$1").replace(/^\//, "");
    const line = match[2] || match[4];
    const value = `${file}:${line}`;
    if (file && !values.includes(value)) values.push(value);
    if (values.length >= 6) break;
  }
  return values;
}

function extractAssertions(log) {
  const lines = log.split(/\r?\n/).map(clean).filter(Boolean);
  return [...new Set(lines.filter((line) => /\b(?:AssertionError|TypeError|ReferenceError)\b|\b(?:expected|actual|operator)\s*[:=]/i.test(line)).map((line) => line.slice(-240)))].slice(0, 4);
}

function highSignalLines(value) {
  const lines = String(value || "").split(/\r?\n/).map(clean).filter(Boolean);
  const selected = lines.filter((line) => /(?:not ok\b|\bFAIL(?:ED)?\b|AssertionError|Error:|expected\b|actual\b|✖|×)/i.test(line));
  return (selected.length ? selected : lines.slice(-4)).map((line) => line.slice(-360));
}

function clean(value) { return String(value || "").trim(); }
function count(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }

module.exports = { summarizeVerificationFailure };
