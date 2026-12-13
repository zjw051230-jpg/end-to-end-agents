const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { computeWorkspacePatchState } = require("../tools/diffTool");
const { getVerificationProfile } = require("./verificationProfiles");

function parseTestCounts(output) {
  const text = String(output || "");
  const summary = { testsExecuted: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0 };
  function lastCount(pattern) {
    let found = null;
    for (const match of text.matchAll(pattern)) found = Number(match[1]);
    return found;
  }

  const testCount = lastCount(/(?:^|\n)\s*(?:ℹ\s*|#\s*)tests?\s+(\d+)\s*(?:\r?$)/gim);
  const passCount = lastCount(/(?:^|\n)\s*(?:ℹ\s*|#\s*)pass(?:ed)?\s+(\d+)\s*(?:\r?$)/gim);
  const failCount = lastCount(/(?:^|\n)\s*(?:ℹ\s*|#\s*)fail(?:ed)?\s+(\d+)\s*(?:\r?$)/gim);
  const skippedCount = lastCount(/(?:^|\n)\s*(?:ℹ\s*|#\s*)skipped\s+(\d+)\s*(?:\r?$)/gim);
  if (testCount !== null) summary.testsExecuted = testCount;
  if (passCount !== null) summary.testsPassed = passCount;
  if (failCount !== null) summary.testsFailed = failCount;
  if (skippedCount !== null) summary.testsSkipped = skippedCount;

  const vitestLines = [...text.matchAll(/(?:^|\n)\s*Tests?\s+([^\n\r]+)\s*/gi)].map((match) => match[1].trim());
  const vitestLine = vitestLines.at(-1);
  if (vitestLine) {
    const passed = vitestLine.match(/(\d+)\s+passed\b/i);
    const failed = vitestLine.match(/(\d+)\s+failed\b/i);
    const skipped = vitestLine.match(/(\d+)\s+skipped\b/i);
    const total = vitestLine.match(/\((\d+)\)/);
    if (passed || failed || skipped || total) {
      summary.testsPassed = passed ? Number(passed[1]) : 0;
      summary.testsFailed = failed ? Number(failed[1]) : 0;
      summary.testsSkipped = skipped ? Number(skipped[1]) : 0;
      summary.testsExecuted = total ? Number(total[1]) : summary.testsPassed + summary.testsFailed + summary.testsSkipped;
    }
  }
  return summary;
}

function minimalEnvironment() {
  const environment = { NODE_ENV: "test" };
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "WINDIR"]) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  return environment;
}

function outputString(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function expandNodeTestDirectories(command, args, workspaceRoot) {
  if (command !== process.execPath || args[0] !== "--test") return args;
  const expanded = ["--test"];
  let expandedDirectory = false;
  for (const argument of args.slice(1)) {
    const absolutePath = path.resolve(workspaceRoot, argument);
    let stats;
    try { stats = fs.statSync(absolutePath); } catch { expanded.push(argument); continue; }
    if (!stats.isDirectory()) { expanded.push(argument); continue; }
    expandedDirectory = true;
    const files = [];
    function walk(directory) {
      let children;
      try { children = fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name, "en")); } catch { return; }
      for (const child of children) {
        const childPath = path.join(directory, child.name);
        if (child.isDirectory()) {
          if (child.name !== "node_modules" && child.name !== ".git") walk(childPath);
        } else if (child.isFile() && child.name.endsWith(".test.js")) {
          files.push(path.relative(workspaceRoot, childPath).split(path.sep).join("/"));
        }
      }
    }
    walk(absolutePath);
    expanded.push(...files);
  }
  // Current Node releases do not accept directories as positional --test paths.
  // Enumerating registered directory profiles here keeps their declarative args
  // stable while still passing explicit files to Node without invoking a shell.
  return expandedDirectory && expanded.length > 1 ? expanded : args;
}

function writeVerificationLog(logDir, receiptId, stdout, stderr) {
  if (!logDir) return null;
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `${receiptId}.log`);
  const temporary = `${logPath}.tmp-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  fs.writeFileSync(temporary, `STDOUT\n${stdout}\nSTDERR\n${stderr}\n`, { mode: 0o600 });
  fs.renameSync(temporary, logPath);
  return logPath;
}

function runVerification({ workspaceRoot, baseCommit, profileId, profiles, timeoutMs, maxOutputBytes, logDir } = {}) {
  const profile = getVerificationProfile(profiles, profileId);
  if (typeof profile.command !== "string" || !Array.isArray(profile.args) || profile.args.some((argument) => typeof argument !== "string")) {
    throw new TypeError(`Registered verification profile ${profileId} has an invalid command definition`);
  }
  const outputLimit = Number.isInteger(maxOutputBytes) && maxOutputBytes >= 0
    ? maxOutputBytes
    : Number.isInteger(profile.maxOutputBytes) && profile.maxOutputBytes >= 0 ? profile.maxOutputBytes : 65536;
  const timeoutLimit = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : Number.isFinite(profile.timeoutMs) && profile.timeoutMs > 0 ? profile.timeoutMs : 30000;
  const startedAt = Date.now();
  const invocationArgs = expandNodeTestDirectories(profile.command, profile.args, workspaceRoot);
  const result = spawnSync(profile.command, invocationArgs, {
    cwd: workspaceRoot,
    shell: false,
    timeout: timeoutLimit,
    maxBuffer: Math.max(outputLimit, 1),
    encoding: "utf8",
    env: minimalEnvironment(),
  });
  const durationMs = Date.now() - startedAt;
  let stdout = outputString(result.stdout);
  let stderr = outputString(result.stderr);
  const combinedBytes = Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8");
  let outputTruncated = Boolean(result.error && result.error.code === "ENOBUFS") || combinedBytes > outputLimit;
  if (outputTruncated) {
    const stdoutBytes = Buffer.from(stdout);
    const stderrBytes = Buffer.from(stderr);
    const stdoutBudget = Math.min(stdoutBytes.length, Math.floor(outputLimit * (combinedBytes ? stdoutBytes.length / combinedBytes : 0)));
    const stderrBudget = Math.max(0, outputLimit - stdoutBudget);
    stdout = stdoutBytes.subarray(Math.max(0, stdoutBytes.length - stdoutBudget)).toString("utf8");
    stderr = stderrBytes.subarray(Math.max(0, stderrBytes.length - stderrBudget)).toString("utf8");
  }
  const parsed = parseTestCounts(`${stdout}\n${stderr}`);
  const timedOut = Boolean(result.error && result.error.code === "ETIMEDOUT")
    || Boolean(result.signal && result.error && /timed out/i.test(result.error.message || ""));
  const exitCode = Number.isInteger(result.status) ? result.status : null;
  const patchState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
  const passed = !timedOut && !outputTruncated && exitCode === 0 && parsed.testsExecuted > 0 && parsed.testsFailed === 0;
  let failureReason = null;
  if (parsed.testsExecuted === 0) failureReason = "ZERO_TESTS_EXECUTED";
  else if (timedOut) failureReason = "TIMEOUT";
  else if (outputTruncated) failureReason = "OUTPUT_LIMIT_EXCEEDED";
  else if (exitCode !== 0) failureReason = "NON_ZERO_EXIT";
  else if (parsed.testsFailed > 0) failureReason = "TESTS_FAILED";
  else if (!passed) failureReason = "VERIFICATION_FAILED";

  const receiptId = crypto.randomUUID();
  const logPath = writeVerificationLog(logDir, receiptId, stdout, stderr);
  return {
    receiptId,
    baseCommit: patchState.baseCommit,
    patchHash: patchState.patchHash,
    profileId,
    exitCode,
    timedOut,
    testsExecuted: parsed.testsExecuted,
    testsPassed: parsed.testsPassed,
    testsFailed: parsed.testsFailed,
    testsSkipped: parsed.testsSkipped,
    passed,
    failureReason,
    durationMs,
    stdoutTail: stdout.slice(-4000),
    stderrTail: stderr.slice(-4000),
    outputTruncated,
    logPath,
    completedAt: new Date().toISOString(),
  };
}

module.exports = { runVerification, parseTestCounts };
