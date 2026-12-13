const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWorkspaceManager, resolveTarget, createWorkspacePolicy } = require("../workspace");
const { createFile } = require("../tools/editEngine");
const { computeWorkspacePatchState } = require("../tools/diffTool");
const { DEFAULT_PATCHBOARD_PROFILES, resolveVerificationProfiles } = require("./verificationProfiles");
const { runVerification, parseTestCounts } = require("./verifier");
const { evaluatePreCompletionChecklist } = require("./preCompletionChecklist");

const projectRoot = path.resolve(__dirname, "../../../..");
const fixturePath = path.join(projectRoot, "fixtures/patchboard");

describe("host-enforced verification engine", () => {
  let tempRoot;
  let manager;
  let workspace;
  let profiles;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "verification-engine-"));
    manager = createWorkspaceManager({ projectRoot, workspacesRoot: path.join(tempRoot, "runs") });
    const target = resolveTarget({ projectRoot, env: {} });
    workspace = await manager.prepareWorkspace({ runId: "verification-engine", target });
    profiles = resolveVerificationProfiles("patchboard");
  });

  afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  test("registered Patchboard unit and full profiles pass in an isolated workspace", () => {
    expect(DEFAULT_PATCHBOARD_PROFILES.find((profile) => profile.id === "unit")).toMatchObject({
      command: process.execPath, runner: "node-test-harness", args: ["tests/domain", "tests/services"], timeoutMs: 30000, shell: false,
    });
    expect(DEFAULT_PATCHBOARD_PROFILES.find((profile) => profile.id === "full")).toMatchObject({
      command: process.execPath, runner: "node-test-harness", args: ["tests"], timeoutMs: 60000, shell: false,
    });
    const unit = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "unit", profiles });
    expect(unit).toMatchObject({ passed: true, profileId: "unit", testsExecuted: expect.any(Number), testsFailed: 0 });
    const full = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "full", profiles });
    expect(full).toMatchObject({ passed: true, profileId: "full", testsExecuted: 35, testsFailed: 0 });
  });

  test("verification uses a minimal environment and rejects unregistered profiles", () => {
    const envTestPath = path.join(workspace.workspacePath, "verification-env.test.js");
    fs.writeFileSync(envTestPath, [
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('secret variables are absent', () => {",
      "  assert.equal(process.env.LLM_API_KEY, undefined);",
      "  assert.equal(process.env.ARK_API_KEY, undefined);",
      "});",
    ].join("\n"));
    const priorLlm = process.env.LLM_API_KEY;
    const priorArk = process.env.ARK_API_KEY;
    process.env.LLM_API_KEY = "must-not-cross-process-boundary";
    process.env.ARK_API_KEY = "must-not-cross-process-boundary";
    try {
      const envProfiles = resolveVerificationProfiles("custom", [{
        id: "environment", runner: "node-test-harness", command: process.execPath, args: ["verification-env.test.js"], timeoutMs: 30000,
      }]);
      expect(runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "environment", profiles: envProfiles })).toMatchObject({ passed: true, testsExecuted: 1 });
    } finally {
      if (priorLlm === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = priorLlm;
      if (priorArk === undefined) delete process.env.ARK_API_KEY;
      else process.env.ARK_API_KEY = priorArk;
      fs.rmSync(envTestPath, { force: true });
    }
    expect(() => runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "user-shell", profiles })).toThrow(expect.objectContaining({ code: "UNKNOWN_VERIFICATION_PROFILE" }));
  });

  test("custom slow and noisy profiles enforce timeout and output caps", () => {
    const custom = resolveVerificationProfiles("custom", [
      { id: "slow", command: process.execPath, args: ["-e", "setTimeout(() => process.exit(0), 800)"], timeoutMs: 30, maxOutputBytes: 1024 },
      { id: "noisy", command: process.execPath, args: ["-e", "process.stdout.write('x'.repeat(100000))"], timeoutMs: 30000, maxOutputBytes: 64 },
    ]);
    const slow = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "slow", profiles: custom });
    expect(slow.timedOut).toBe(true);
    expect(slow.passed).toBe(false);
    const noisy = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "noisy", profiles: custom });
    expect(noisy.outputTruncated).toBe(true);
    expect(Buffer.byteLength(`${noisy.stdoutTail}${noisy.stderrTail}`)).toBeLessThanOrEqual(64);
  });

  test("zero-test profiles fail even when their process exits successfully", () => {
    const emptyProfiles = resolveVerificationProfiles("custom", [{
      id: "empty", command: process.execPath, args: ["-e", "process.exit(0)"], timeoutMs: 30000,
    }]);
    const receipt = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "empty", profiles: emptyProfiles });
    expect(receipt).toMatchObject({ exitCode: 0, testsExecuted: 0, passed: false, failureReason: "ZERO_TESTS_EXECUTED" });
  });

  test("isolates verification from host files", () => {
    const hostFile = path.join(tempRoot, "outside-workspace-secret.txt");
    const testFile = path.join(workspace.workspacePath, "host-isolation.test.js");
    fs.writeFileSync(hostFile, "host-only\n");
    fs.writeFileSync(testFile, [
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      `test('host file reads are denied', () => assert.throws(() => fs.readFileSync(${JSON.stringify(hostFile)}), { code: 'ERR_ACCESS_DENIED' }));`,
    ].join("\n"));
    const sandboxProfiles = resolveVerificationProfiles("custom", [{
      id: "sandbox", runner: "node-test-harness", command: process.execPath,
      args: ["host-isolation.test.js"], timeoutMs: 30000,
    }]);
    try {
      const receipt = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "sandbox", profiles: sandboxProfiles });
      expect(receipt).toMatchObject({ passed: true, testsExecuted: 1, testsPassed: 1, testsFailed: 0 });
    } finally {
      fs.rmSync(testFile, { force: true });
      fs.rmSync(hostFile, { force: true });
    }
  });

  test("requires genuine completed test results", () => {
    const skipFile = path.join(workspace.workspacePath, "skip-only.test.js");
    fs.writeFileSync(skipFile, [
      "const test = require('node:test');",
      "test.skip('skip-only test', () => {});",
    ].join("\n"));
    const custom = resolveVerificationProfiles("custom", [
      { id: "spoof", command: process.execPath, args: ["-e", "process.stdout.write('ℹ pass 10\\n')"], timeoutMs: 30000 },
      { id: "skipped", runner: "node-test-harness", command: process.execPath, args: ["skip-only.test.js"], timeoutMs: 30000 },
      { id: "crash", command: process.execPath, args: ["-e", "process.exit(17)"], timeoutMs: 30000 },
    ]);
    try {
      const spoofed = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "spoof", profiles: custom });
      expect(spoofed).toMatchObject({ exitCode: 0, testsExecuted: 0, passed: false, failureReason: "ZERO_TESTS_EXECUTED" });
      const skipped = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "skipped", profiles: custom });
      expect(skipped).toMatchObject({ exitCode: 0, testsExecuted: 1, testsPassed: 0, testsSkipped: 1, passed: false, failureReason: "ZERO_TESTS_PASSED" });
      const crash = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "crash", profiles: custom });
      expect(crash).toMatchObject({ exitCode: 17, testsExecuted: 0, passed: false, failureReason: "NON_ZERO_EXIT" });
    } finally {
      fs.rmSync(skipFile, { force: true });
    }
  });

  test("rejects patch changes during verification", () => {
    const realWorkspacePath = fs.realpathSync(workspace.workspacePath);
    const targetPath = path.join(realWorkspacePath, "src/verification-mutated-target.txt");
    const testPath = path.join(realWorkspacePath, "verification-mutation.test.js");
    fs.writeFileSync(targetPath, "before\n");
    fs.writeFileSync(testPath, [
      "const test = require('node:test');",
      "const fs = require('node:fs');",
      `test('mutates the workspace', () => fs.writeFileSync(${JSON.stringify(targetPath)}, 'after\\n'));`,
    ].join("\n"));
    const mutationProfiles = resolveVerificationProfiles("custom", [{
      id: "mutate", runner: "node-test-harness", command: process.execPath,
      args: ["verification-mutation.test.js"], timeoutMs: 30000,
    }]);
    try {
      const receipt = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "mutate", profiles: mutationProfiles });
      expect(receipt).toMatchObject({ passed: false, failureReason: "WORKSPACE_MUTATED_DURING_VERIFICATION" });
      expect(receipt.patchHash).not.toBe(computeWorkspacePatchState({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit }).patchHash);
    } finally {
      fs.rmSync(targetPath, { force: true });
      fs.rmSync(testPath, { force: true });
    }
  });

  test("PreCompletionChecklist accepts a current receipt and invalidates it after edits", () => {
    const policy = createWorkspacePolicy({ workspaceRoot: workspace.workspacePath, writablePrefixes: ["src", workspace.ownershipMarker] });
    const baselineReceipt = { profileId: "full", testsExecuted: 35, passed: true };
    const created = createFile({ workspaceRoot: workspace.workspacePath, relativePath: "src/verification-change.js", content: "module.exports = 'ready';\n", policy });
    expect(created.ok).toBe(true);
    const latestVerificationReceipt = runVerification({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profileId: "full", profiles });
    const ready = evaluatePreCompletionChecklist({
      workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, policy,
      baselineReceipt, latestVerificationReceipt,
    });
    expect(ready.ready).toBe(true);
    expect(ready.failedChecks).toEqual([]);

    fs.appendFileSync(path.join(workspace.workspacePath, "src/verification-change.js"), "// changed after receipt\n");
    const stale = evaluatePreCompletionChecklist({
      workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, policy,
      baselineReceipt, latestVerificationReceipt,
    });
    expect(stale.ready).toBe(false);
    expect(stale.failedChecks).toContain("receipt_matches_current_patch");

    fs.writeFileSync(path.join(workspace.workspacePath, "README.md"), "out of scope\n");
    const currentPatch = computeWorkspacePatchState({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit });
    const outOfScope = evaluatePreCompletionChecklist({
      workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, policy,
      baselineReceipt, latestVerificationReceipt,
      requireDeliveryApproval: true, approvedPatchHash: "previous-approval",
    });
    expect(outOfScope.failedChecks).toContain("changes_within_scope");
    expect(outOfScope.failedChecks).toContain("delivery_approval_current");
    expect(currentPatch.hasChanges).toBe(true);
  });

  test("Node and Vitest summary formats are parsed into counts", () => {
    expect(parseTestCounts("ℹ tests 8\nℹ pass 6\nℹ fail 1\nℹ skipped 1")).toEqual({ testsExecuted: 8, testsPassed: 6, testsFailed: 1, testsSkipped: 1 });
    expect(parseTestCounts("# tests 3\n# pass 2\n# fail 0\n# skipped 1")).toEqual({ testsExecuted: 3, testsPassed: 2, testsFailed: 0, testsSkipped: 1 });
    expect(parseTestCounts("Tests  4 passed | 1 skipped (5)")).toEqual({ testsExecuted: 5, testsPassed: 4, testsFailed: 0, testsSkipped: 1 });
  });
});
