const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { computeWorkspacePatchState } = require("../tools/diffTool");
const { getVerificationProfile } = require("./verificationProfiles");

const HARNESS_PATH = path.join(__dirname, "nodeTestHarness.js");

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

function minimalEnvironment(temporaryDirectory, reportPath) {
  const environment = {
    TMPDIR: temporaryDirectory,
    NODE_ENV: "test",
    PATH: process.env.PATH || "",
  };
  if (reportPath) environment.REPORT_FILE = reportPath;
  return environment;
}

function outputString(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function pathIsInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function expandTestTargets(targets, workspaceRoot) {
  const realRoot = fs.realpathSync(workspaceRoot);
  const files = [];
  function walk(directory) {
    const realDirectory = fs.realpathSync(directory);
    if (!pathIsInside(realRoot, realDirectory)) throw new Error("Verification test target resolves outside the workspace");
    const children = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const child of children) {
      if (child.name === "node_modules" || child.name === ".git") continue;
      const childPath = path.join(directory, child.name);
      if (child.isDirectory()) walk(childPath);
      else if (child.isFile() && child.name.endsWith(".test.js")) {
        files.push(path.relative(workspaceRoot, childPath).split(path.sep).join("/"));
      }
    }
  }

  for (const target of targets) {
    const absolutePath = path.resolve(workspaceRoot, target);
    if (!pathIsInside(realRoot, absolutePath)) throw new Error("Verification test target is outside the workspace");
    let stats;
    try { stats = fs.statSync(absolutePath); } catch { files.push(target); continue; }
    if (stats.isDirectory()) walk(absolutePath);
    else {
      const realTarget = fs.realpathSync(absolutePath);
      if (!pathIsInside(realRoot, realTarget)) throw new Error("Verification test file resolves outside the workspace");
      files.push(target);
    }
  }
  return [...new Set(files)];
}

function createPrivateReportDirectory() {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "verification-private-"));
  fs.chmodSync(temporaryDirectory, 0o700);
  const realTemporaryDirectory = fs.realpathSync(temporaryDirectory);
  const reportPath = path.join(realTemporaryDirectory, `test-report-${crypto.randomUUID()}.json`);
  const descriptor = fs.openSync(reportPath, "wx", 0o600);
  fs.closeSync(descriptor);
  const reportStats = fs.lstatSync(reportPath);
  return { temporaryDirectory, realTemporaryDirectory, reportPath, reportIdentity: { dev: reportStats.dev, ino: reportStats.ino } };
}

function readStructuredReport(reportPath, reportIdentity, expectedFiles) {
  try {
    const stats = fs.lstatSync(reportPath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.dev !== reportIdentity.dev || stats.ino !== reportIdentity.ino) return null;
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    if (!report || typeof report !== "object" || !Array.isArray(report.files)
      || !report.files.every((file) => typeof file === "string")
      || JSON.stringify(report.files) !== JSON.stringify(expectedFiles)) return null;
    const countKeys = ["testsExecuted", "testsPassed", "testsFailed", "testsSkipped"];
    if (!countKeys.every((key) => Number.isSafeInteger(report[key]) && report[key] >= 0)) return null;
    if (report.testsPassed + report.testsFailed > report.testsExecuted
      || report.testsSkipped > report.testsExecuted) return null;
    return {
      testsExecuted: report.testsExecuted,
      testsPassed: report.testsPassed,
      testsFailed: report.testsFailed,
      testsSkipped: report.testsSkipped,
    };
  } catch {
    return null;
  }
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
  const prePatchState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
  const privateTemp = createPrivateReportDirectory();
  const isHarnessProfile = profile.runner === "node-test-harness";
  let expectedFiles = [];
  let invocationArgs = [...profile.args];
  let environment = minimalEnvironment(privateTemp.realTemporaryDirectory, isHarnessProfile ? privateTemp.reportPath : undefined);
  if (isHarnessProfile) {
    const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
    const realHarnessPath = fs.realpathSync(HARNESS_PATH);
    expectedFiles = expandTestTargets(profile.args, realWorkspaceRoot);
    invocationArgs = [
      "--permission",
      `--allow-fs-read=${realWorkspaceRoot}`,
      `--allow-fs-read=${privateTemp.realTemporaryDirectory}`,
      `--allow-fs-read=${realHarnessPath}`,
      `--allow-fs-write=${realWorkspaceRoot}`,
      `--allow-fs-write=${privateTemp.realTemporaryDirectory}`,
      realHarnessPath,
      ...expectedFiles,
    ];
  }

  const startedAt = Date.now();
  const result = spawnSync(profile.command, invocationArgs, {
    cwd: isHarnessProfile ? fs.realpathSync(workspaceRoot) : workspaceRoot,
    shell: false,
    timeout: timeoutLimit,
    maxBuffer: Math.max(outputLimit, 1),
    encoding: "utf8",
    env: environment,
  });
  const durationMs = Date.now() - startedAt;
  let stdout = outputString(result.stdout);
  let stderr = outputString(result.stderr);
  const combinedBytes = Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8");
  const outputTruncated = Boolean(result.error && result.error.code === "ENOBUFS") || combinedBytes > outputLimit;
  if (outputTruncated) {
    const stdoutBytes = Buffer.from(stdout);
    const stderrBytes = Buffer.from(stderr);
    const stdoutBudget = Math.min(stdoutBytes.length, Math.floor(outputLimit * (combinedBytes ? stdoutBytes.length / combinedBytes : 0)));
    const stderrBudget = Math.max(0, outputLimit - stdoutBudget);
    stdout = stdoutBytes.subarray(Math.max(0, stdoutBytes.length - stdoutBudget)).toString("utf8");
    stderr = stderrBytes.subarray(Math.max(0, stderrBytes.length - stderrBudget)).toString("utf8");
  }

  const timedOut = Boolean(result.error && result.error.code === "ETIMEDOUT")
    || Boolean(result.signal && result.error && /timed out/i.test(result.error.message || ""));
  const exitCode = Number.isInteger(result.status) ? result.status : null;
  const postPatchState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
  const workspaceMutated = prePatchState.patchHash !== postPatchState.patchHash;
  let testCounts = null;
  if (isHarnessProfile && !result.error && exitCode !== null) {
    testCounts = readStructuredReport(privateTemp.reportPath, privateTemp.reportIdentity, expectedFiles);
  }
  const counts = testCounts || { testsExecuted: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0 };

  let failureReason = null;
  const launchFailed = Boolean(result.error && !timedOut && result.error.code !== "ENOBUFS");
  if (workspaceMutated) failureReason = "WORKSPACE_MUTATED_DURING_VERIFICATION";
  else if (launchFailed) failureReason = "LAUNCH_FAILED";
  else if (timedOut) failureReason = "TIMEOUT";
  else if (testCounts && testCounts.testsFailed > 0) failureReason = "TESTS_FAILED";
  else if (exitCode !== null && exitCode !== 0) failureReason = "NON_ZERO_EXIT";
  else if (outputTruncated) failureReason = "OUTPUT_LIMIT_EXCEEDED";
  else if (!testCounts || testCounts.testsExecuted === 0) failureReason = "ZERO_TESTS_EXECUTED";
  else if (testCounts.testsPassed < 1) failureReason = "ZERO_TESTS_PASSED";

  const passed = failureReason === null
    && exitCode === 0
    && counts.testsPassed >= 1
    && counts.testsFailed === 0;
  if (!passed && failureReason === null) failureReason = "VERIFICATION_FAILED";

  const receiptId = crypto.randomUUID();
  const logPath = writeVerificationLog(logDir, receiptId, stdout, stderr);
  const receipt = {
    receiptId,
    baseCommit: prePatchState.baseCommit,
    patchHash: prePatchState.patchHash,
    profileId,
    exitCode,
    timedOut,
    testsExecuted: counts.testsExecuted,
    testsPassed: counts.testsPassed,
    testsFailed: counts.testsFailed,
    testsSkipped: counts.testsSkipped,
    passed,
    failureReason,
    durationMs,
    stdoutTail: stdout.slice(-4000),
    stderrTail: stderr.slice(-4000),
    outputTruncated,
    logPath,
    completedAt: new Date().toISOString(),
  };
  fs.rmSync(privateTemp.temporaryDirectory, { recursive: true, force: true });
  return receipt;
}

async function runVerificationAsync({ workspaceRoot, baseCommit, profileId, profiles, timeoutMs, maxOutputBytes, logDir, signal } = {}) {
  const profile = getVerificationProfile(profiles, profileId);
  if (typeof profile.command !== "string" || !Array.isArray(profile.args) || profile.args.some((argument) => typeof argument !== "string")) {
    throw new TypeError(`Registered verification profile ${profileId} has an invalid command definition`);
  }
  if (signal?.aborted) throw verificationCancelledError();

  const outputLimit = Number.isInteger(maxOutputBytes) && maxOutputBytes >= 0
    ? maxOutputBytes
    : Number.isInteger(profile.maxOutputBytes) && profile.maxOutputBytes >= 0 ? profile.maxOutputBytes : 65536;
  const timeoutLimit = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : Number.isFinite(profile.timeoutMs) && profile.timeoutMs > 0 ? profile.timeoutMs : 30000;
  const prePatchState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
  const privateTemp = createPrivateReportDirectory();
  try {
    if (signal?.aborted) throw verificationCancelledError();
    const isHarnessProfile = profile.runner === "node-test-harness";
    let expectedFiles = [];
    let invocationArgs = [...profile.args];
    const environment = minimalEnvironment(privateTemp.realTemporaryDirectory, isHarnessProfile ? privateTemp.reportPath : undefined);
    if (isHarnessProfile) {
      const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
      const realHarnessPath = fs.realpathSync(HARNESS_PATH);
      expectedFiles = expandTestTargets(profile.args, realWorkspaceRoot);
      invocationArgs = [
        "--permission",
        `--allow-fs-read=${realWorkspaceRoot}`,
        `--allow-fs-read=${privateTemp.realTemporaryDirectory}`,
        `--allow-fs-read=${realHarnessPath}`,
        `--allow-fs-write=${realWorkspaceRoot}`,
        `--allow-fs-write=${privateTemp.realTemporaryDirectory}`,
        realHarnessPath,
        ...expectedFiles,
      ];
    }

    const startedAt = Date.now();
    const processResult = await runChildAsync({
      command: profile.command,
      args: invocationArgs,
      cwd: isHarnessProfile ? fs.realpathSync(workspaceRoot) : workspaceRoot,
      env: environment,
      timeoutMs: timeoutLimit,
      outputLimit,
      signal,
    });
    if (signal?.aborted || processResult.aborted) throw verificationCancelledError();

    let stdout = processResult.stdout;
    let stderr = processResult.stderr;
    const outputTruncated = processResult.outputTruncated;
    const timedOut = processResult.timedOut;
    const exitCode = processResult.exitCode;
    const postPatchState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
    if (signal?.aborted) throw verificationCancelledError();
    const workspaceMutated = prePatchState.patchHash !== postPatchState.patchHash;
    let testCounts = null;
    if (isHarnessProfile && !processResult.error && exitCode !== null) {
      testCounts = readStructuredReport(privateTemp.reportPath, privateTemp.reportIdentity, expectedFiles);
    }
    const counts = testCounts || { testsExecuted: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0 };

    let failureReason = null;
    const launchFailed = Boolean(processResult.error && !timedOut && processResult.error.code !== "ENOBUFS");
    if (workspaceMutated) failureReason = "WORKSPACE_MUTATED_DURING_VERIFICATION";
    else if (launchFailed) failureReason = "LAUNCH_FAILED";
    else if (timedOut) failureReason = "TIMEOUT";
    else if (testCounts && testCounts.testsFailed > 0) failureReason = "TESTS_FAILED";
    else if (exitCode !== null && exitCode !== 0) failureReason = "NON_ZERO_EXIT";
    else if (outputTruncated) failureReason = "OUTPUT_LIMIT_EXCEEDED";
    else if (!testCounts || testCounts.testsExecuted === 0) failureReason = "ZERO_TESTS_EXECUTED";
    else if (testCounts.testsPassed < 1) failureReason = "ZERO_TESTS_PASSED";

    const passed = failureReason === null
      && exitCode === 0
      && counts.testsPassed >= 1
      && counts.testsFailed === 0;
    if (!passed && failureReason === null) failureReason = "VERIFICATION_FAILED";

    if (signal?.aborted) throw verificationCancelledError();
    const receiptId = crypto.randomUUID();
    const logPath = writeVerificationLog(logDir, receiptId, stdout, stderr);
    if (signal?.aborted) throw verificationCancelledError();
    return {
      receiptId,
      baseCommit: prePatchState.baseCommit,
      patchHash: prePatchState.patchHash,
      profileId,
      exitCode,
      timedOut,
      testsExecuted: counts.testsExecuted,
      testsPassed: counts.testsPassed,
      testsFailed: counts.testsFailed,
      testsSkipped: counts.testsSkipped,
      passed,
      failureReason,
      durationMs: Date.now() - startedAt,
      stdoutTail: stdout.slice(-4000),
      stderrTail: stderr.slice(-4000),
      outputTruncated,
      logPath,
      completedAt: new Date().toISOString(),
    };
  } finally {
    fs.rmSync(privateTemp.temporaryDirectory, { recursive: true, force: true });
  }
}

function runChildAsync({ command, args, cwd, env, timeoutMs, outputLimit, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(verificationCancelledError());
      return;
    }
    let child;
    try {
      child = spawn(command, args, { cwd, shell: false, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ stdout: "", stderr: "", error, exitCode: null, timedOut: false, outputTruncated: false, aborted: false });
      return;
    }

    const stdout = createBoundedCollector(outputLimit);
    const stderr = createBoundedCollector(outputLimit);
    let spawnError = null;
    let timedOut = false;
    let aborted = false;
    let closed = false;
    let timeoutTimer;
    let forceKillTimer;
    const terminate = (reason) => {
      if (closed) return;
      if (reason === "timeout") timedOut = true;
      else aborted = true;
      try { child.kill("SIGTERM"); } catch { /* process may have already exited */ }
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          if (!closed) {
            try { child.kill("SIGKILL"); } catch { /* process may have already exited */ }
          }
        }, 500);
      }
    };
    const onAbort = () => terminate("abort");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (exitCode, exitSignal) => {
      closed = true;
      clearTimeout(timeoutTimer);
      clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) aborted = true;
      const output = combineBoundedOutput(stdout, stderr, outputLimit);
      resolve({
        ...output,
        error: spawnError,
        exitCode: Number.isInteger(exitCode) ? exitCode : null,
        signal: exitSignal,
        timedOut,
        aborted,
      });
    });
  });
}

function createBoundedCollector(limit) {
  const chunks = [];
  let capturedBytes = 0;
  let totalBytes = 0;
  return {
    push(chunk) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += bytes.length;
      const remaining = Math.max(0, limit - capturedBytes);
      if (remaining > 0) {
        const selected = bytes.subarray(0, remaining);
        chunks.push(selected);
        capturedBytes += selected.length;
      }
    },
    get bytes() { return Buffer.concat(chunks); },
    get totalBytes() { return totalBytes; },
  };
}

function combineBoundedOutput(stdout, stderr, outputLimit) {
  let stdoutBytes = stdout.bytes;
  let stderrBytes = stderr.bytes;
  const combinedBytes = stdout.totalBytes + stderr.totalBytes;
  const outputTruncated = combinedBytes > outputLimit;
  if (outputTruncated) {
    const stdoutBudget = Math.min(stdoutBytes.length, Math.floor(outputLimit * (combinedBytes ? stdout.totalBytes / combinedBytes : 0)));
    const stderrBudget = Math.max(0, outputLimit - stdoutBudget);
    stdoutBytes = stdoutBytes.subarray(Math.max(0, stdoutBytes.length - stdoutBudget));
    stderrBytes = stderrBytes.subarray(Math.max(0, stderrBytes.length - stderrBudget));
  }
  return {
    stdout: stdoutBytes.toString("utf8"),
    stderr: stderrBytes.toString("utf8"),
    outputTruncated,
  };
}

function verificationCancelledError() {
  const error = new Error("Verification was cancelled");
  error.code = "RUN_CANCELLED";
  return error;
}

module.exports = { runVerification, runVerificationAsync, parseTestCounts };
