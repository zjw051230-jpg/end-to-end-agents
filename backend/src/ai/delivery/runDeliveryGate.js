const { spawnSync } = require("node:child_process");
const { evaluatePreCompletionChecklist } = require("../verification/preCompletionChecklist");
const { computeWorkspacePatchState } = require("../tools/diffTool");

function gateError(statusCode, code, message, details) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

function previewRunDelivery({ run, policy } = {}) {
  const workspace = run?.workspace;
  if (!workspace?.workspacePath || !workspace?.baseCommit) {
    throw gateError(409, "WORKSPACE_UNAVAILABLE", "Run workspace is unavailable");
  }
  const checklist = evaluatePreCompletionChecklist({
    workspaceRoot: workspace.workspacePath,
    baseCommit: workspace.baseCommit,
    policy,
    baselineReceipt: run.baselineReceipt,
    latestVerificationReceipt: run.latestVerificationReceipt,
    requireDeliveryApproval: true,
    approvedPatchHash: run.approvals?.delivery?.patchHash || null,
  });
  const patchState = computeWorkspacePatchState({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit });
  return {
    runId: run.id,
    branchName: workspace.branch,
    baseCommit: workspace.baseCommit,
    currentPatchHash: patchState.patchHash,
    changedFiles: patchState.changedFiles,
    additions: patchState.additions,
    deletions: patchState.deletions,
    patchText: patchState.patchText,
    verificationReceipt: run.latestVerificationReceipt || null,
    approvedPatchHash: run.approvals?.delivery?.patchHash || null,
    checklist,
    canCommit: checklist.ready,
    remoteDisabled: workspace.targetKind === "builtin_fixture",
    status: checklist.ready ? "delivery_ready" : "delivery_blocked",
  };
}

function commitRunDelivery({ run, runController, policy } = {}) {
  const preview = previewRunDelivery({ run, policy });
  const receipt = run.latestVerificationReceipt;
  if (run.status === "committed") throw gateError(409, "ALREADY_COMMITTED", "Run is already committed", { status: run.status });
  if (!receipt || receipt.passed !== true || !(receipt.testsExecuted > 0)) {
    throw gateError(409, "VERIFICATION_REQUIRED", "Successful verification is required", { verificationReceipt: receipt || null });
  }
  if (receipt.patchHash !== preview.currentPatchHash) {
    throw gateError(409, "STALE_VERIFICATION_RECEIPT", "Verification receipt does not match the current patch", { verifiedPatchHash: receipt.patchHash, currentPatchHash: preview.currentPatchHash });
  }
  const approvedHash = run.approvals?.delivery?.patchHash;
  if (approvedHash !== preview.currentPatchHash) {
    throw gateError(409, run.approvals?.delivery ? "STALE_DELIVERY_APPROVAL" : "DELIVERY_APPROVAL_REQUIRED", "Delivery approval does not match the current patch", { approvedPatchHash: approvedHash || null, currentPatchHash: preview.currentPatchHash });
  }
  if (!preview.checklist.ready) throw gateError(409, "DELIVERY_CHECKLIST_FAILED", "Delivery checklist failed", preview.checklist);

  const cwd = run.workspace.workspacePath;
  git(cwd, ["add", "--", ...preview.changedFiles]);
  const commitMessage = [
    `feat: deliver run ${run.id}`,
    "",
    `Run: ${run.id}`,
    `Requirement: ${String(run.requirement || "").replace(/[\r\n]+/g, " ")}`,
    `Patch-Hash: ${preview.currentPatchHash}`,
    `Tests-Passed: ${receipt.testsPassed}`,
  ].join("\n");
  git(cwd, ["-c", "user.name=End-to-End Agents", "-c", "user.email=end-to-end-agents@example.invalid", "commit", "--file", "-"], commitMessage);
  const commitHash = git(cwd, ["rev-parse", "HEAD"]);
  const status = git(cwd, ["status", "--porcelain"]);
  if (status) throw gateError(409, "WORKSPACE_NOT_CLEAN", "Workspace is not clean after commit", { status });
  const committedAt = new Date().toISOString();
  const deliveryPayload = { commitHash, committedAt, patchHash: preview.currentPatchHash, changedFiles: preview.changedFiles, verificationReceipt: receipt };
  if (!runController?.eventStore?.append || !runController?.runStore?.replayFromEvents) {
    throw new TypeError("runController must expose eventStore.append and runStore.replayFromEvents");
  }
  runController.eventStore.append(run.id, "run.committed", deliveryPayload);
  const task = runController.runStore.replayFromEvents(run.id);
  return { task, delivery: { ...preview, status: "committed", commitHash, committedAt } };
}

function previewRunRemoteDelivery({ run } = {}) {
  if (run?.workspace?.targetKind === "builtin_fixture") return { runId: run.id, status: "remote_disabled", remoteDisabled: true, message: "Remote push and PR are disabled for sandbox runs." };
  if (run?.status !== "committed") throw gateError(409, "COMMIT_REQUIRED", "Run must be committed before remote delivery", { status: run?.status });
  return { runId: run.id, status: "remote_preview", remoteDisabled: false, requiresExplicitApproval: true, requiredFields: ["explicitApproval", "allowPush", "allowPrCreate", "confirmedBranchName", "confirmedCommitHash"] };
}

function rejectSandboxRemotePr({ run } = {}) {
  if (run?.workspace?.targetKind === "builtin_fixture") throw gateError(403, "SANDBOX_REMOTE_DISABLED", "Remote delivery is disabled for sandbox runs", { remoteDisabled: true });
}

function git(cwd, args, input) {
  const result = spawnSync("git", args, { cwd, shell: false, encoding: "utf8", input, maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw gateError(409, "GIT_COMMAND_FAILED", (result.stderr || "git command failed").trim(), { status: result.status });
  return (result.stdout || "").trim();
}

module.exports = { previewRunDelivery, commitRunDelivery, previewRunRemoteDelivery, rejectSandboxRemotePr };
