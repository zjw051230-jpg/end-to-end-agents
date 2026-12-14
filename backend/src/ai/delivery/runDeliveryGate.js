const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { evaluatePreCompletionChecklist } = require("../verification/preCompletionChecklist");
const { computeWorkspacePatchState, getGitDiff } = require("../tools/diffTool");
const { assertPathInWorkspace, createWorkspacePolicy } = require("../workspace/workspacePolicy");

const COMMIT_ELIGIBLE_STATUSES = new Set(["verified", "awaiting_delivery_approval"]);

function gateError(statusCode, code, message, details) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

function readableFiles(workspaceRoot, files, policy) {
  return files.filter((relativePath) => {
    try {
      assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy });
      return true;
    } catch {
      return false;
    }
  });
}

function countDiffLines(patchText) {
  let additions = 0;
  let deletions = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let inHunk = false;
  for (const line of patchText.split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (oldRemaining === 0 && newRemaining === 0) { inHunk = false; continue; }
    if (line.startsWith("+") && newRemaining > 0) { additions += 1; newRemaining -= 1; }
    else if (line.startsWith("-") && oldRemaining > 0) { deletions += 1; oldRemaining -= 1; }
    else if (line.startsWith(" ")) { oldRemaining = Math.max(0, oldRemaining - 1); newRemaining = Math.max(0, newRemaining - 1); }
    else if (line.startsWith("\\")) continue;
    if (oldRemaining === 0 && newRemaining === 0) inHunk = false;
  }
  return { additions, deletions };
}

function previewRunDelivery({ run, policy } = {}) {
  const workspace = run?.workspace;
  if (!workspace?.workspacePath || !workspace?.baseCommit) {
    throw gateError(409, "WORKSPACE_UNAVAILABLE", "Run workspace is unavailable");
  }
  const effectivePolicy = policyWithRunScope(workspace.workspacePath, policy, run.writablePrefixes);
  const reviewGeneration = Number(run.reviewGeneration || 1);
  const checklist = evaluatePreCompletionChecklist({
    workspaceRoot: workspace.workspacePath,
    baseCommit: workspace.baseCommit,
    policy: effectivePolicy,
    baselineReceipt: run.baselineReceipt,
    latestVerificationReceipt: run.latestVerificationReceipt,
    requireDeliveryApproval: true,
    approvedPatchHash: Number(run.approvals?.delivery?.reviewGeneration || 1) === reviewGeneration ? run.approvals?.delivery?.patchHash || null : null,
  });
  const patchState = computeWorkspacePatchState({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit });
  const allowedFiles = readableFiles(workspace.workspacePath, patchState.changedFiles, effectivePolicy);
  const publicDiff = getGitDiff({
    workspaceRoot: workspace.workspacePath,
    baseCommit: workspace.baseCommit,
    policy: effectivePolicy,
    maxLines: Number.MAX_SAFE_INTEGER,
  });
  const counts = countDiffLines(publicDiff.patchText);
  const publicChecklist = { ...checklist, changedFiles: allowedFiles };
  const commitEligible = COMMIT_ELIGIBLE_STATUSES.has(run.status);
  const canCommit = commitEligible && checklist.ready;
  return {
    runId: run.id,
    reviewGeneration,
    branchName: workspace.branch,
    baseCommit: workspace.baseCommit,
    currentPatchHash: patchState.patchHash,
    changedFiles: allowedFiles,
    additions: counts.additions,
    deletions: counts.deletions,
    patchText: publicDiff.patchText,
    verificationReceipt: run.latestVerificationReceipt || null,
    approvedPatchHash: Number(run.approvals?.delivery?.reviewGeneration || 1) === reviewGeneration ? run.approvals?.delivery?.patchHash || null : null,
    checklist: publicChecklist,
    canCommit,
    remoteDisabled: workspace.targetKind === "builtin_fixture",
    status: canCommit ? "delivery_ready" : "delivery_blocked",
  };
}

function commitRunDelivery({ run, runController, policy, expectedPatchHash, reviewGeneration } = {}) {
  if (!COMMIT_ELIGIBLE_STATUSES.has(run?.status)) {
    throw gateError(409, "RUN_NOT_COMMIT_ELIGIBLE", "Run is not eligible for delivery commit", { status: run?.status });
  }
  const preview = previewRunDelivery({ run, policy });
  if (expectedPatchHash !== undefined || reviewGeneration !== undefined) {
    if (reviewGeneration === undefined || Number(reviewGeneration) !== Number(run.reviewGeneration || 1)) {
      throw gateError(409, "STALE_REVIEW_GENERATION", "The delivery review has been superseded", { reviewGeneration: run.reviewGeneration || 1 });
    }
    if (expectedPatchHash === undefined || expectedPatchHash !== preview.currentPatchHash) {
      throw gateError(409, "STALE_PATCH_HASH", "The workspace patch has changed since preview", { currentPatchHash: preview.currentPatchHash });
    }
  }
  if (Number(run.approvals?.delivery?.reviewGeneration || 1) !== Number(run.reviewGeneration || 1)) {
    throw gateError(409, "STALE_REVIEW_GENERATION", "Delivery approval does not match the current review", { reviewGeneration: run.reviewGeneration || 1 });
  }
  const receipt = run.latestVerificationReceipt;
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
  if (typeof runController?.commitDelivery !== "function") {
    throw new TypeError("runController must expose commitDelivery");
  }

  const cwd = validateWorkspaceOwnership(run);
  const expectedBranch = `ai-run/${run.id}`;
  assertWorkspaceHead(cwd, run.workspace.baseCommit, expectedBranch);

  const candidate = computeWorkspacePatchState({ workspaceRoot: cwd, baseCommit: run.workspace.baseCommit });
  assertCandidateHash(candidate, preview.currentPatchHash);
  const changedFiles = validateChangedFiles(candidate.changedFiles, run.writablePrefixes);
  const commitMessage = [
    `feat: deliver run ${run.id}`,
    "",
    `Run: ${run.id}`,
    `Requirement: ${String(run.requirement || "").replace(/[\r\n]+/g, " ")}`,
    `Patch-Hash: ${preview.currentPatchHash}`,
    `Tests-Passed: ${receipt.testsPassed}`,
  ].join("\n");

  const indexDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "run-delivery-index-"));
  const indexPath = path.join(indexDirectory, "index");
  const indexEnv = { ...process.env, GIT_INDEX_FILE: indexPath, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  try {
    git(cwd, ["--literal-pathspecs", "read-tree", run.workspace.baseCommit], undefined, { env: indexEnv });
    if (changedFiles.length) {
      git(cwd, [
        "-c", "core.hooksPath=/dev/null",
        "-c", "core.autocrlf=false",
        "--literal-pathspecs", "add", "--", ...changedFiles,
      ], undefined, { env: indexEnv });
    }

    const treeHash = git(cwd, ["-c", "core.autocrlf=false", "write-tree"], undefined, { env: indexEnv });
    verifyCandidateTree(cwd, run.workspace.baseCommit, treeHash, changedFiles);
    assertCandidateHash(computeWorkspacePatchState({ workspaceRoot: cwd, baseCommit: run.workspace.baseCommit }), preview.currentPatchHash);
    assertWorkspaceHead(cwd, run.workspace.baseCommit, expectedBranch);

    const commitHash = git(cwd, [
      "-c", "user.name=End-to-End Agents",
      "-c", "user.email=end-to-end-agents@example.invalid",
      "commit-tree", treeHash,
      "-p", run.workspace.baseCommit,
      "-m", commitMessage,
    ]);
    assertCandidateHash(computeWorkspacePatchState({ workspaceRoot: cwd, baseCommit: run.workspace.baseCommit }), preview.currentPatchHash);
    assertWorkspaceHead(cwd, run.workspace.baseCommit, expectedBranch);
    git(cwd, ["update-ref", `refs/heads/${expectedBranch}`, commitHash, run.workspace.baseCommit]);
    git(cwd, ["-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "reset", "--hard", commitHash]);
    const status = git(cwd, ["status", "--porcelain"]);
    if (status) throw gateError(409, "WORKSPACE_NOT_CLEAN", "Workspace is not clean after commit", { status });

    const committedAt = new Date().toISOString();
    const deliveryPayload = {
      commitHash,
      committedAt,
      patchHash: preview.currentPatchHash,
      changedFiles,
      verificationReceipt: receipt,
    };
    const task = runController.commitDelivery(run.id, deliveryPayload);
    return { task, delivery: { ...preview, status: "committed", commitHash, committedAt } };
  } finally {
    fs.rmSync(indexDirectory, { recursive: true, force: true });
  }
}

function validateWorkspaceOwnership(run) {
  const workspacePath = run.workspace.workspacePath;
  let stats;
  try { stats = fs.lstatSync(workspacePath); } catch {
    throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace is unavailable");
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace is not an owned directory");
  }
  const realWorkspace = fs.realpathSync(workspacePath);
  const gitRoot = git(realWorkspace, ["rev-parse", "--show-toplevel"]);
  if (path.resolve(gitRoot) !== realWorkspace) {
    throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace does not own its Git root");
  }
  if (run.workspace.branch !== `ai-run/${run.id}`) {
    throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace branch metadata does not match this run");
  }
  const markerName = run.workspace.ownershipMarker;
  const markerMatch = typeof markerName === "string" && markerName.match(/^\.e2e-agent-owner-([A-Za-z0-9_-]+)\.json$/);
  if (!markerMatch) throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace ownership marker is unavailable");
  const markerPath = path.join(realWorkspace, markerName);
  let markerStats;
  let marker;
  try {
    markerStats = fs.lstatSync(markerPath);
    if (!markerStats.isFile() || markerStats.isSymbolicLink()) throw new Error("invalid marker");
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace ownership marker is missing or invalid");
  }
  if (marker.runId !== run.id || marker.ownershipToken !== markerMatch[1]) {
    throw gateError(409, "WORKSPACE_OWNERSHIP_REQUIRED", "Run workspace ownership marker does not match this run");
  }
  return realWorkspace;
}

function assertWorkspaceHead(cwd, baseCommit, expectedBranch) {
  const head = git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const branch = git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch !== expectedBranch || head !== baseCommit) {
    throw gateError(409, "WORKSPACE_HEAD_CHANGED", "Workspace branch or parent commit changed before delivery", {
      expectedBranch,
      branch,
      expectedHead: baseCommit,
      head,
    });
  }
}

function assertCandidateHash(candidate, expectedHash) {
  if (candidate.patchHash !== expectedHash) {
    throw gateError(409, "CANDIDATE_CONTENT_DRIFT", "Workspace content changed after verification", {
      verifiedPatchHash: expectedHash,
      currentPatchHash: candidate.patchHash,
    });
  }
}

function validateChangedFiles(changedFiles, writablePrefixes) {
  if (!Array.isArray(changedFiles)) throw gateError(409, "UNSAFE_CHANGED_PATH", "Candidate changed files are invalid");
  for (const relativePath of changedFiles) {
    if (typeof relativePath !== "string" || !relativePath || relativePath.startsWith("bytes:")
      || relativePath.includes("\0") || path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)
      || relativePath.split(/[\\/]/).includes("..")) {
      throw gateError(409, "UNSAFE_CHANGED_PATH", "Candidate contains a path that cannot be staged literally", { relativePath });
    }
    if (Array.isArray(writablePrefixes) && !writablePrefixes.some((prefix) => relativePath === prefix || relativePath.startsWith(`${prefix}/`))) {
      throw gateError(409, "SCOPE_DENIED", "Candidate contains a file outside the persisted writable scope", { relativePath });
    }
  }
  return [...changedFiles];
}

function policyWithRunScope(workspaceRoot, policy, writablePrefixes) {
  const supplied = policy || createWorkspacePolicy({ workspaceRoot });
  if (writablePrefixes === null) return supplied;
  if (writablePrefixes === undefined) writablePrefixes = [];
  return createWorkspacePolicy({ workspaceRoot, writablePrefixes, forbiddenSegments: [...(supplied.forbiddenSegments || [])] });
}

function verifyCandidateTree(cwd, baseCommit, treeHash, changedFiles) {
  const diffPaths = splitNul(gitBuffer(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", baseCommit, treeHash]));
  const stagedFiles = diffPaths.map(decodePath);
  if (stagedFiles.some((relativePath) => relativePath === null)
    || JSON.stringify([...stagedFiles].sort()) !== JSON.stringify([...changedFiles].sort())) {
    throw gateError(409, "CANDIDATE_CONTENT_DRIFT", "Staged tree does not match the verified changed-file set", { stagedFiles });
  }

  const treeEntries = parseTreeEntries(gitBuffer(cwd, ["ls-tree", "-rz", "--full-tree", treeHash]));
  for (const relativePath of changedFiles) {
    const entry = treeEntries.get(relativePath);
    const absolutePath = path.resolve(cwd, ...relativePath.split("/"));
    let diskEntry = null;
    try { diskEntry = readWorkspaceEntry(absolutePath); } catch (error) {
      if (!error || !["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    }
    if (!entry && !diskEntry) continue;
    if (!entry || !diskEntry || entry.mode !== diskEntry.mode || entry.type !== "blob") {
      throw gateError(409, "CANDIDATE_CONTENT_DRIFT", "Staged path mode does not match verified workspace content", { relativePath });
    }
    const blob = gitBuffer(cwd, ["cat-file", "blob", entry.objectHash]);
    if (!blob.equals(diskEntry.bytes)) {
      throw gateError(409, "CANDIDATE_CONTENT_DRIFT", "A Git filter altered verified workspace bytes", { relativePath });
    }
  }
}

function readWorkspaceEntry(absolutePath) {
  const stats = fs.lstatSync(absolutePath);
  if (stats.isSymbolicLink()) return { mode: "120000", bytes: fs.readlinkSync(absolutePath, { encoding: "buffer" }) };
  if (stats.isFile()) return { mode: stats.mode & 0o111 ? "100755" : "100644", bytes: fs.readFileSync(absolutePath) };
  throw gateError(409, "UNSUPPORTED_WORKSPACE_ENTRY", "Candidate workspace entry is not a regular file or symlink");
}

function parseTreeEntries(buffer) {
  const entries = new Map();
  for (const record of splitNul(buffer)) {
    const separator = record.indexOf(0x09);
    if (separator < 0) continue;
    const metadata = record.subarray(0, separator).toString("ascii").split(" ");
    const relativePath = decodePath(record.subarray(separator + 1));
    if (relativePath !== null) entries.set(relativePath, { mode: metadata[0], type: metadata[1], objectHash: metadata[2] });
  }
  return entries;
}

function splitNul(buffer) {
  const values = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    values.push(buffer.subarray(start, index));
    start = index + 1;
  }
  if (start < buffer.length) values.push(buffer.subarray(start));
  return values;
}

function decodePath(pathBytes) {
  const value = pathBytes.toString("utf8");
  return Buffer.from(value, "utf8").equals(pathBytes) ? value : null;
}

function previewRunRemoteDelivery({ run } = {}) {
  if (run?.workspace?.targetKind === "builtin_fixture") return { runId: run.id, status: "remote_disabled", remoteDisabled: true, message: "Remote push and PR are disabled for sandbox runs." };
  if (run?.status !== "committed") throw gateError(409, "COMMIT_REQUIRED", "Run must be committed before remote delivery", { status: run?.status });
  return { runId: run.id, status: "remote_preview", remoteDisabled: false, requiresExplicitApproval: true, requiredFields: ["explicitApproval", "allowPush", "allowPrCreate", "confirmedBranchName", "confirmedCommitHash"] };
}

function rejectSandboxRemotePr({ run } = {}) {
  if (run?.workspace?.targetKind === "builtin_fixture") throw gateError(403, "SANDBOX_REMOTE_DISABLED", "Remote delivery is disabled for sandbox runs", { remoteDisabled: true });
}

function git(cwd, args, input, options = {}) {
  const result = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: "utf8",
    input,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env || process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw gateError(409, "GIT_COMMAND_FAILED", (result.stderr || "git command failed").trim(), { status: result.status });
  return (result.stdout || "").trim();
}

function gitBuffer(cwd, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: null,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env || process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw gateError(409, "GIT_COMMAND_FAILED", (result.stderr || Buffer.from("git command failed")).toString("utf8").trim(), { status: result.status });
  return result.stdout || Buffer.alloc(0);
}

module.exports = { previewRunDelivery, commitRunDelivery, previewRunRemoteDelivery, rejectSandboxRemotePr, countDiffLines };
