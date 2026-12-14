const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { previewRunDelivery, commitRunDelivery, previewRunRemoteDelivery, rejectSandboxRemotePr } = require("./runDeliveryGate");
const { createWorkspacePolicy } = require("../workspace/workspacePolicy");

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-gate-"));
  const source = path.join(root, "source");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(source); fs.mkdirSync(workspace);
  for (const cwd of [source, workspace]) {
    git(cwd, "init", "-q");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base");
  }
  git(workspace, "branch", "-M", "ai-run/run-test");
  const ownershipMarker = ".e2e-agent-owner-test-token.json";
  fs.writeFileSync(path.join(workspace, ownershipMarker), JSON.stringify({ runId: "run-test", ownershipToken: "test-token" }));
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), `${ownershipMarker}\n`);
  fs.writeFileSync(path.join(source, "source.txt"), "untouched\n");
  const baseCommit = git(workspace, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(workspace, "change.txt"), "change\n");
  const run = {
    id: "run-test", requirement: "Add a safe change", status: "verified",
    writablePrefixes: null,
    workspace: { workspacePath: workspace, baseCommit, branch: "ai-run/run-test", ownershipMarker, targetKind: "builtin_fixture" },
    baselineReceipt: { passed: true },
    latestVerificationReceipt: { passed: true, testsExecuted: 1, testsPassed: 1, patchHash: null, baseCommit },
    approvals: { delivery: { patchHash: null } },
  };
  const policy = createWorkspacePolicy({ workspaceRoot: workspace });
  return { root, source, workspace, run, policy };
}

function clean(f) { fs.rmSync(f.root, { recursive: true, force: true }); }

describe("isolated run delivery gate", () => {
  let f;
  afterEach(() => { if (f) clean(f); f = null; });

  it("requires delivery approval before commit", () => {
    f = fixture();
    f.run.latestVerificationReceipt.patchHash = previewRunDelivery({ run: f.run, policy: f.policy }).currentPatchHash;
    f.run.approvals = {};
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy })).toThrow(expect.objectContaining({ code: "DELIVERY_APPROVAL_REQUIRED", statusCode: 409 }));
  });

  it("counts hunk lines beginning with triple signs and ignores file headers", () => {
    f = fixture();
    fs.writeFileSync(path.join(f.workspace, "change.txt"), "--bar\n");
    git(f.workspace, "add", "change.txt");
    git(f.workspace, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "baseline file");
    f.run.workspace.baseCommit = git(f.workspace, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(f.workspace, "change.txt"), "++foo\n");
    const preview = previewRunDelivery({ run: f.run, policy: f.policy });
    expect(preview.patchText).toContain("--- a/change.txt");
    expect(preview.patchText).toContain("+++ b/change.txt");
    expect(preview.patchText).toContain("---bar");
    expect(preview.patchText).toContain("+++foo");
    expect(preview).toMatchObject({ additions: 1, deletions: 1 });
  });

  it("requires a successful verification receipt", () => {
    f = fixture();
    f.run.latestVerificationReceipt = null;
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy })).toThrow(expect.objectContaining({ code: "VERIFICATION_REQUIRED", statusCode: 409 }));
    f.run.latestVerificationReceipt = { passed: false, testsExecuted: 1, testsPassed: 0, patchHash: "failed", baseCommit: f.run.workspace.baseCommit };
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy })).toThrow(expect.objectContaining({ code: "VERIFICATION_REQUIRED", statusCode: 409 }));
  });

  it("invalidates verification and approval when the workspace patch changes", () => {
    f = fixture();
    const hash = previewRunDelivery({ run: f.run, policy: f.policy }).currentPatchHash;
    f.run.latestVerificationReceipt.patchHash = hash;
    f.run.approvals.delivery.patchHash = hash;
    fs.appendFileSync(path.join(f.workspace, "change.txt"), "later\n");
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy })).toThrow(expect.objectContaining({ code: "STALE_VERIFICATION_RECEIPT", statusCode: 409 }));
    f.run.latestVerificationReceipt.patchHash = previewRunDelivery({ run: f.run, policy: f.policy }).currentPatchHash;
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy })).toThrow(expect.objectContaining({ code: "STALE_DELIVERY_APPROVAL", statusCode: 409 }));
  });

  it("rejects a changed parent commit before publishing the candidate tree", () => {
    f = fixture();
    const hash = previewRunDelivery({ run: f.run, policy: f.policy }).currentPatchHash;
    f.run.latestVerificationReceipt.patchHash = hash;
    f.run.approvals.delivery.patchHash = hash;
    git(f.workspace, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "unexpected parent");

    expect(() => commitRunDelivery({ run: f.run, policy: f.policy, runController: { commitDelivery() {} } }))
      .toThrow(expect.objectContaining({ code: "WORKSPACE_HEAD_CHANGED", statusCode: 409 }));
  });

  it("blocks non-eligible runs and filters forbidden patch paths from previews", () => {
    f = fixture();
    const cancelled = { ...f.run, status: "cancelled" };
    expect(previewRunDelivery({ run: cancelled, policy: f.policy })).toMatchObject({ canCommit: false, status: "delivery_blocked" });
    expect(() => commitRunDelivery({ run: cancelled, policy: f.policy }))
      .toThrow(expect.objectContaining({ code: "RUN_NOT_COMMIT_ELIGIBLE", statusCode: 409 }));

    fs.mkdirSync(path.join(f.workspace, "private"));
    fs.writeFileSync(path.join(f.workspace, "private", "hidden.txt"), "hidden-contents-must-not-leak\n");
    const privatePolicy = createWorkspacePolicy({ workspaceRoot: f.workspace, forbiddenSegments: [".git", "node_modules", ".env", ".env.local", "key", "private"] });
    const current = previewRunDelivery({ run: f.run, policy: privatePolicy });
    expect(current.canCommit).toBe(false);
    expect(current.changedFiles).not.toContain("private/hidden.txt");
    expect(current.patchText).not.toContain("hidden-contents-must-not-leak");
    expect(current.patchText).not.toContain("private/hidden.txt");
    expect(current.checklist.changedFiles).not.toContain("private/hidden.txt");
  });

  it("commits verified approved files only in the isolated workspace", () => {
    f = fixture();
    const hash = previewRunDelivery({ run: f.run, policy: f.policy }).currentPatchHash;
    f.run.latestVerificationReceipt.patchHash = hash;
    f.run.approvals.delivery.patchHash = hash;
    const events = [];
    const ctl = { commitDelivery: (_id, payload) => { events.push({ type: "run.committed", payload }); return { ...f.run, status: "committed" }; } };
    const result = commitRunDelivery({ run: f.run, runController: ctl, policy: f.policy });
    expect(result.task.status).toBe("committed");
    expect(result.delivery.commitHash).toMatch(/^[a-f0-9]{40}$/);
    expect(git(f.workspace, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(f.source, "source.txt"), "utf8")).toBe("untouched\n");
    expect(git(f.workspace, "log", "-1", "--format=%B")).not.toMatch(/Co-Authored-By:.*Claude/i);
    expect(events[0].type).toBe("run.committed");
  });

  it("binds preview and commit to persisted scope and review generation before Git mutation", () => {
    f = fixture();
    const patchHash = previewRunDelivery({ run: f.run, policy: f.policy }).currentPatchHash;
    f.run.latestVerificationReceipt.patchHash = patchHash;
    f.run.approvals.delivery.patchHash = patchHash;
    f.run.writablePrefixes = ["src"];
    const scoped = previewRunDelivery({ run: f.run, policy: f.policy });
    expect(scoped.reviewGeneration).toBe(1);
    expect(scoped.canCommit).toBe(false);

    f.run.writablePrefixes = null;
    f.run.reviewGeneration = 2;
    f.run.approvals.delivery.reviewGeneration = 2;
    const before = git(f.workspace, "rev-parse", "HEAD");
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy, expectedPatchHash: patchHash, reviewGeneration: 1 }))
      .toThrow(expect.objectContaining({ code: "STALE_REVIEW_GENERATION", statusCode: 409 }));
    expect(() => commitRunDelivery({ run: f.run, policy: f.policy, expectedPatchHash: "old-hash", reviewGeneration: 2 }))
      .toThrow(expect.objectContaining({ code: "STALE_PATCH_HASH", statusCode: 409 }));
    expect(git(f.workspace, "rev-parse", "HEAD")).toBe(before);
  });

  it("blocks sandbox remote PRs and previews", () => {
    f = fixture();
    expect(previewRunDelivery({ run: f.run, policy: f.policy }).remoteDisabled).toBe(true);
    expect(() => rejectSandboxRemotePr({ run: f.run })).toThrow(expect.objectContaining({ code: "SANDBOX_REMOTE_DISABLED", statusCode: 403 }));
    expect(previewRunRemoteDelivery({ run: f.run }).remoteDisabled).toBe(true);
  });
});
