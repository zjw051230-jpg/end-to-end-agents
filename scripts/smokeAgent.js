#!/usr/bin/env node
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { runCodingEvalSuite, runAblationSuite, ABLATION_ARMS } = require("../backend/src/ai/evaluation/coding");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const ALL_TASKS = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"];

async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  const config = options.mode === "live"
    ? require("../backend/src/config").getConfig()
    : { projectRoot: PROJECT_ROOT };
  const outFile = options.out
    ? path.resolve(options.out)
    : path.join(os.tmpdir(), `coding-eval-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);

  const report = options.ablation
    ? await runAblationSuite({
      projectRoot: PROJECT_ROOT,
      config,
      taskIds: options.tasks,
      arms: options.arms,
      trials: options.trials,
      mode: options.mode,
      memoryEnabled: options.memoryEnabled,
      outFile,
    })
    : await runCodingEvalSuite({
      projectRoot: PROJECT_ROOT,
      config,
      taskIds: options.tasks,
      arm: options.arm,
      trials: options.trials,
      mode: options.mode,
      memoryEnabled: options.memoryEnabled,
      outFile,
    });

  if (options.ablation) {
    process.stdout.write(`Coding agent ablation (${report.mode}; ${report.trials} trial(s))\n`);
    for (const row of report.comparison) {
      process.stdout.write(`  ${row.arm}: ${row.metrics.passedCount}/${row.metrics.taskCount} trial-task runs passed; pass^k ${row.metrics.passPowK.ratio}\n`);
    }
    process.stdout.write(`JSON report: ${outFile}\n`);
    return report.matrix.length > 0 && report.matrix.every((row) => options.arms.every((arm) => row.arms[arm]?.passed)) ? 0 : 1;
  }

  const passedCount = report.metrics.passedCount;
  const taskCount = report.metrics.taskCount;
  process.stdout.write(`Coding agent evaluation (${report.mode})\n`);
  for (const result of report.results) {
    process.stdout.write(`  ${result.passed ? "PASS" : "FAIL"} ${result.id} — ${result.title}\n`);
    if (!result.passed && result.hiddenAcceptance?.failureReason) {
      process.stdout.write(`    hidden acceptance: ${result.hiddenAcceptance.failureReason}\n`);
    }
    if (!result.passed && result.publicRegression?.failureReason) {
      process.stdout.write(`    public regression: ${result.publicRegression.failureReason}\n`);
    }
  }
  process.stdout.write(`Result: ${passedCount}/${taskCount} tasks passed\n`);
  process.stdout.write(`JSON report: ${outFile}\n`);
  return taskCount > 0 && passedCount === taskCount ? 0 : 1;
}

function parseArguments(argv) {
  const options = { mode: "scripted", tasks: ["T01"], out: null, ablation: false, arms: [...ABLATION_ARMS], arm: "full-repair", trials: 1, memoryEnabled: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--mode") {
      options.mode = requiredValue(argv, ++index, argument);
      if (options.mode !== "scripted" && options.mode !== "live") throw new Error("--mode must be scripted or live");
    } else if (argument === "--tasks") {
      const value = requiredValue(argv, ++index, argument);
      options.tasks = parseTaskList(value);
    } else if (argument === "--all") {
      options.tasks = [...ALL_TASKS];
    } else if (argument === "--ablation") {
      options.ablation = true;
    } else if (argument === "--memory") {
      const value = requiredValue(argv, ++index, argument);
      if (value !== "on" && value !== "off") throw new Error("--memory must be on or off");
      options.memoryEnabled = value === "on";
    } else if (argument === "--arms") {
      options.arms = parseArmList(requiredValue(argv, ++index, argument));
    } else if (argument === "--arm") {
      options.arm = requiredValue(argv, ++index, argument);
      if (options.arm !== "full-repair") throw new Error('--arm must be "full-repair" for standalone evaluation');
    } else if (argument === "--trials") {
      const value = Number(requiredValue(argv, ++index, argument));
      if (!Number.isInteger(value) || value < 1) throw new Error("--trials must be a positive integer");
      options.trials = value;
    } else if (argument === "--out") {
      options.out = requiredValue(argv, ++index, argument);
    } else {
      throw new Error(`Unknown option: ${argument}`);
    }
  }
  const unknown = options.tasks.filter((id) => !ALL_TASKS.includes(id));
  if (unknown.length) throw new Error(`Unknown task id: ${unknown.join(", ")}`);
  if (options.ablation && options.memoryEnabled) throw new Error("--memory on is unavailable with --ablation; cross-task memory stays disabled by default for benchmark cleanliness");
  if (!options.ablation && options.arm !== "full-repair") throw new Error('--arm must be "full-repair" for standalone evaluation');
  return options;
}

function parseArmList(value) {
  const arms = value.split(",").map((arm) => arm.trim()).filter(Boolean);
  if (!arms.length) throw new Error("--arms requires at least one arm");
  if (new Set(arms).size !== arms.length) throw new Error("--arms cannot contain duplicate arm names");
  const unknown = arms.filter((arm) => !ABLATION_ARMS.includes(arm));
  if (unknown.length) throw new Error(`Unknown ablation arm: ${unknown.join(", ")}`);
  return arms;
}

function parseTaskList(value) {
  const tasks = value.split(",").map((task) => task.trim()).filter(Boolean);
  if (!tasks.length) throw new Error("--tasks requires at least one task id");
  if (new Set(tasks).size !== tasks.length) throw new Error("--tasks cannot contain duplicate task ids");
  return tasks;
}

function requiredValue(argv, index, option) {
  const value = argv[index];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`Coding agent evaluation failed: ${String(error?.message || "Unable to complete the evaluation").slice(0, 500)}\n`);
  process.exitCode = 1;
});
