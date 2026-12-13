const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { parseTestCounts } = require("../../verification/verifier");

const HARNESS_PATH = path.resolve(__dirname, "../../verification/nodeTestHarness.js");
const DEFAULT_TIMEOUT_MS = 30000;
const OUTPUT_TAIL_LIMIT = 4000;

async function runHiddenAcceptance({ workspaceRoot, acceptanceTestPath, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  let privateTmpDir;
  let result;
  try {
    if (typeof workspaceRoot !== "string" || typeof acceptanceTestPath !== "string") {
      throw new TypeError("workspaceRoot and acceptanceTestPath are required");
    }
    const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
    const realAcceptanceTestPath = fs.realpathSync(acceptanceTestPath);
    const realHarnessPath = fs.realpathSync(HARNESS_PATH);
    if (!fs.statSync(realWorkspaceRoot).isDirectory()) throw new Error("workspaceRoot must be a directory");
    if (!fs.statSync(realAcceptanceTestPath).isFile()) throw new Error("acceptanceTestPath must be a file");

    privateTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-eval-acceptance-"));
    fs.chmodSync(privateTmpDir, 0o700);
    privateTmpDir = fs.realpathSync(privateTmpDir);
    const reportPath = path.join(privateTmpDir, `report-${crypto.randomUUID()}.json`);
    const reportDescriptor = fs.openSync(reportPath, "wx", 0o600);
    fs.closeSync(reportDescriptor);
    const reportStats = fs.lstatSync(reportPath);

    const args = [
      "--permission",
      `--allow-fs-read=${realWorkspaceRoot}`,
      `--allow-fs-read=${realAcceptanceTestPath}`,
      `--allow-fs-read=${privateTmpDir}`,
      `--allow-fs-read=${realHarnessPath}`,
      `--allow-fs-write=${privateTmpDir}`,
      realHarnessPath,
      realAcceptanceTestPath,
    ];
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    result = await runChild({
      args,
      cwd: realWorkspaceRoot,
      timeoutMs: timeout,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH || "",
        TMPDIR: privateTmpDir,
        EVAL_WORKSPACE_ROOT: realWorkspaceRoot,
        REPORT_FILE: reportPath,
      },
    });

    const report = readReport(reportPath, reportStats);
    const parsedCounts = report || parseTestCounts(`${result.stdout}\n${result.stderr}`);
    const counts = {
      testsExecuted: parsedCounts.testsExecuted || 0,
      testsPassed: parsedCounts.testsPassed || 0,
      testsFailed: parsedCounts.testsFailed || 0,
      testsSkipped: parsedCounts.testsSkipped || 0,
    };
    const durationMs = Date.now() - startedAt;
    let failureReason = null;
    if (result.spawnError) failureReason = "LAUNCH_FAILED";
    else if (result.timedOut) failureReason = "TIMEOUT";
    else if (counts.testsFailed > 0) failureReason = "TESTS_FAILED";
    else if (result.exitCode !== 0) failureReason = "NON_ZERO_EXIT";
    else if (counts.testsExecuted === 0) failureReason = "ZERO_TESTS_EXECUTED";
    else if (counts.testsPassed === 0) failureReason = "ZERO_TESTS_PASSED";

    return {
      passed: failureReason === null,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      ...counts,
      durationMs,
      stdoutTail: result.stdout.slice(-OUTPUT_TAIL_LIMIT),
      stderrTail: result.stderr.slice(-OUTPUT_TAIL_LIMIT),
      failureReason: failureReason || null,
    };
  } catch (error) {
    return {
      passed: false,
      exitCode: result?.exitCode ?? null,
      timedOut: result?.timedOut || false,
      testsExecuted: 0,
      testsPassed: 0,
      testsFailed: 0,
      testsSkipped: 0,
      durationMs: Date.now() - startedAt,
      stdoutTail: result?.stdout?.slice(-OUTPUT_TAIL_LIMIT) || "",
      stderrTail: result?.stderr?.slice(-OUTPUT_TAIL_LIMIT) || "",
      failureReason: result?.timedOut ? "TIMEOUT" : error?.code === "ENOENT" ? "PATH_NOT_FOUND" : "LAUNCH_FAILED",
    };
  } finally {
    if (privateTmpDir) fs.rmSync(privateTmpDir, { recursive: true, force: true });
  }
}

function readReport(reportPath, expectedStats) {
  try {
    const stats = fs.lstatSync(reportPath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.dev !== expectedStats.dev || stats.ino !== expectedStats.ino) return null;
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    const keys = ["testsExecuted", "testsPassed", "testsFailed", "testsSkipped"];
    if (!report || !keys.every((key) => Number.isSafeInteger(report[key]) && report[key] >= 0)) return null;
    if (report.testsPassed + report.testsFailed > report.testsExecuted || report.testsSkipped > report.testsExecuted) return null;
    return Object.fromEntries(keys.map((key) => [key, report[key]]));
  } catch {
    return null;
  }
}

function runChild({ args, cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;
    let forceTimer;
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
      forceTimer.unref?.();
    }, timeoutMs);
    timeout.unref?.();
    child.stdout.on("data", (chunk) => { stdout = appendTail(stdout, chunk.toString("utf8")); });
    child.stderr.on("data", (chunk) => { stderr = appendTail(stderr, chunk.toString("utf8")); });
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (exitCode) => {
      clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({ exitCode, timedOut, spawnError, stdout, stderr });
    });
  });
}

function appendTail(previous, addition) {
  const combined = previous + addition;
  return combined.length > OUTPUT_TAIL_LIMIT * 2 ? combined.slice(-OUTPUT_TAIL_LIMIT * 2) : combined;
}

module.exports = { runHiddenAcceptance };
