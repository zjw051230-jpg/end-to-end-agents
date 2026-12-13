const fs = require("node:fs");
const path = require("node:path");
const { finished } = require("node:stream/promises");
const { run } = require("node:test");

const hostOpenSync = fs.openSync.bind(fs);
const hostWriteFileSync = fs.writeFileSync.bind(fs);
const hostFstatSync = fs.fstatSync.bind(fs);
const hostCloseSync = fs.closeSync.bind(fs);

function reportDescriptor(reportPath, temporaryDirectory) {
  if (typeof reportPath !== "string" || !path.isAbsolute(reportPath)
    || typeof temporaryDirectory !== "string" || !path.isAbsolute(temporaryDirectory)) {
    throw new Error("Verification report paths must be absolute");
  }
  const reportDirectory = path.resolve(path.dirname(reportPath));
  const privateDirectory = path.resolve(temporaryDirectory);
  if (reportDirectory !== privateDirectory) throw new Error("Verification report must be inside the private temporary directory");

  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const descriptor = hostOpenSync(reportPath, fs.constants.O_WRONLY | fs.constants.O_TRUNC | noFollow);
  if (!hostFstatSync(descriptor).isFile()) {
    hostCloseSync(descriptor);
    throw new Error("Verification report is not a regular file");
  }
  return descriptor;
}

async function runTests(files) {
  const stream = run({ files, isolation: "none" });
  let summary;
  stream.on("test:summary", (event) => { summary = event; });
  stream.resume();
  await finished(stream);
  if (!summary || !summary.counts) throw new Error("Node test runner did not produce a completed summary");

  const counts = summary.counts;
  const numbers = [counts.tests, counts.passed, counts.failed, counts.cancelled, counts.skipped, counts.todo];
  if (!numbers.every(Number.isSafeInteger) || numbers.some((value) => value < 0)) {
    throw new Error("Node test runner produced invalid counts");
  }
  return {
    files,
    testsExecuted: counts.tests,
    testsPassed: counts.passed,
    testsFailed: counts.failed + counts.cancelled,
    testsSkipped: counts.skipped + counts.todo,
  };
}

async function main() {
  const reportPath = process.env.REPORT_FILE;
  const temporaryDirectory = process.env.TMPDIR;
  delete process.env.REPORT_FILE;
  const descriptor = reportDescriptor(reportPath, temporaryDirectory);
  try {
    const files = process.argv.slice(2);
    const report = await runTests(files);
    hostWriteFileSync(descriptor, JSON.stringify(report), "utf8");
    if (report.testsFailed > 0) process.exitCode = 1;
  } finally {
    hostCloseSync(descriptor);
  }
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
