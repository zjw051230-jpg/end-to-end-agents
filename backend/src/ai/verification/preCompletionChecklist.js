const { assertPathInWorkspace } = require("../workspace/workspacePolicy");
const { computeWorkspacePatchState } = require("../tools/diffTool");

function evaluatePreCompletionChecklist({
  workspaceRoot,
  baseCommit,
  policy,
  baselineReceipt,
  latestVerificationReceipt,
  allowNoChanges = false,
  requireDeliveryApproval = false,
  approvedPatchHash = null,
} = {}) {
  const patchState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
  const changesWithinScope = patchState.changedFiles.every((relativePath) => {
    try {
      assertPathInWorkspace({ workspaceRoot, relativePath, mode: "write", policy });
      return true;
    } catch {
      return false;
    }
  });
  const checks = [
    { name: "has_valid_changes", passed: patchState.hasChanges || allowNoChanges },
    { name: "changes_within_scope", passed: changesWithinScope },
    { name: "baseline_known", passed: Boolean(baselineReceipt) },
    { name: "verification_executed", passed: Boolean(latestVerificationReceipt && latestVerificationReceipt.testsExecuted > 0) },
    { name: "verification_passed", passed: Boolean(latestVerificationReceipt && latestVerificationReceipt.passed === true) },
    {
      name: "receipt_matches_current_patch",
      passed: Boolean(latestVerificationReceipt
        && latestVerificationReceipt.patchHash === patchState.patchHash
        && latestVerificationReceipt.baseCommit === patchState.baseCommit),
    },
  ];
  if (requireDeliveryApproval) {
    checks.push({ name: "delivery_approval_current", passed: Boolean(approvedPatchHash && approvedPatchHash === patchState.patchHash) });
  }
  return {
    ready: checks.every((check) => check.passed),
    currentPatchHash: patchState.patchHash,
    changedFiles: patchState.changedFiles,
    checks,
    failedChecks: checks.filter((check) => !check.passed).map((check) => check.name),
  };
}

module.exports = { evaluatePreCompletionChecklist };
