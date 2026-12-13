const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  assertPathInWorkspace,
  computeFixtureFingerprint,
  createWorkspaceManager,
  createWorkspacePolicy,
  ensureBootstrapRepo,
  resolveTarget,
} = require("./index");

const projectRoot = path.resolve(__dirname, "../../../..");
const fixturePath = path.join(projectRoot, "fixtures/patchboard");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(args, cwd, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function writeFile(root, relativePath, contents) {
  const absolutePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, contents);
}

describe("target resolution and isolated workspaces", () => {
  let tempRoots;

  beforeEach(() => {
    tempRoots = [];
  });

  afterEach(() => {
    for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  });

  function tempRoot(prefix = "e2e-workspace-test-") {
    const root = makeTempDir(prefix);
    tempRoots.push(root);
    return root;
  }

  test("defaults to built-in Patchboard when no explicit target is configured", () => {
    const missingConduit = path.resolve(projectRoot, "../conduit-realworld-example-app");
    expect(fs.existsSync(missingConduit)).toBe(false);

    const target = resolveTarget({
      projectRoot,
      env: {},
      config: {
        projectRoot,
        targetRepoPath: missingConduit,
        conduitRepoPath: missingConduit,
        targetRepoExplicit: false,
      },
    });

    expect(target).toEqual({
      kind: "builtin_fixture",
      targetId: "patchboard",
      fixturePath,
      displayName: "Patchboard",
      source: "builtin",
    });
  });

  test.each(["TARGET_REPO_PATH", "CONDUIT_REPO_PATH"])("does not fall back when %s points to a missing path", (variable) => {
    const missingPath = path.join(tempRoot(), "not-a-repository");
    expect(() => resolveTarget({ projectRoot, env: { [variable]: missingPath } })).toThrow(expect.objectContaining({
      code: "TARGET_REPO_NOT_FOUND",
      statusCode: 400,
      details: { targetPath: missingPath, source: `env.${variable}` },
    }));
  });

  test("supports config based explicit targets and direct path precedence", () => {
    const externalPath = tempRoot();
    expect(resolveTarget({
      projectRoot,
      env: {},
      config: { projectRoot, targetRepoExplicit: true, targetRepoPath: externalPath },
    })).toMatchObject({ kind: "external_repo", repoPath: externalPath, source: "config.targetRepoPath" });
    expect(resolveTarget({
      projectRoot,
      env: { TARGET_REPO_PATH: externalPath },
      explicitTargetPath: externalPath,
    })).toMatchObject({ source: "explicitTargetPath" });
  });

  test("builds deterministic four commit bootstraps outside the fixture", async () => {
    const firstRoot = tempRoot();
    const secondRoot = tempRoot();
    const first = await ensureBootstrapRepo({ fixturePath, bootstrapDir: path.join(firstRoot, "bootstrap") });
    const second = await ensureBootstrapRepo({ fixturePath, bootstrapDir: path.join(secondRoot, "bootstrap") });

    expect(first.commitCount).toBe(4);
    expect(first.branch).toBe("main");
    expect(first.baseCommit).toBe(second.baseCommit);
    expect(first.fingerprint).toBe(computeFixtureFingerprint(fixturePath));
    expect(runGit(["rev-list", "--count", "HEAD"], first.repoPath)).toBe("4");
    expect(runGit(["status", "--porcelain"], first.repoPath)).toBe("");
    expect(fs.existsSync(path.join(fixturePath, ".git"))).toBe(false);
    expect(fs.readFileSync(`${first.repoPath}.fingerprint`, "utf8").trim()).toBe(first.fingerprint);

    const reused = await ensureBootstrapRepo({ fixturePath, bootstrapDir: first.repoPath });
    expect(reused.baseCommit).toBe(first.baseCommit);
  });

  test("prepared Patchboard workspaces pass all 35 baseline tests", async () => {
    const root = tempRoot();
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot: path.join(root, "runs") });
    const target = resolveTarget({ projectRoot, env: {} });
    const workspace = await manager.prepareWorkspace({ runId: "patchboard-tests", target });

    const result = spawnSync("npm", ["test"], {
      cwd: workspace.workspacePath,
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, CI: "1" },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/(?:#|ℹ) tests 35/);
  });

  test("concurrent runs can edit independently and cleanup only one run", async () => {
    const root = tempRoot();
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot: path.join(root, "runs") });
    const target = resolveTarget({ projectRoot, env: {} });
    const [alpha, beta] = await Promise.all([
      manager.prepareWorkspace({ runId: "run-alpha", target }),
      manager.prepareWorkspace({ runId: "run-beta", target }),
    ]);

    writeFile(alpha.workspacePath, "README.md", "alpha README\n");
    writeFile(beta.workspacePath, "README.md", "beta README\n");
    writeFile(alpha.workspacePath, "alpha-only.txt", "alpha\n");
    writeFile(beta.workspacePath, "beta-only.txt", "beta\n");
    expect(fs.readFileSync(path.join(alpha.workspacePath, "README.md"), "utf8")).toBe("alpha README\n");
    expect(fs.readFileSync(path.join(beta.workspacePath, "README.md"), "utf8")).toBe("beta README\n");
    expect(fs.existsSync(path.join(alpha.workspacePath, "beta-only.txt"))).toBe(false);
    expect(fs.existsSync(path.join(beta.workspacePath, "alpha-only.txt"))).toBe(false);

    expect(manager.getWorkspace("run-alpha").branch).toBe("ai-run/run-alpha");
    expect(manager.listWorkspaces()).toHaveLength(2);
    expect(manager.cleanupWorkspace("run-alpha")).toBe(true);
    expect(fs.existsSync(alpha.workspacePath)).toBe(false);
    expect(fs.existsSync(beta.workspacePath)).toBe(true);
    expect(fs.readFileSync(path.join(beta.workspacePath, "README.md"), "utf8")).toBe("beta README\n");
    expect(manager.getWorkspace("run-alpha")).toBeNull();
  });

  test("external repo uncommitted changes remain untouched during workspace lifecycle", async () => {
    const root = tempRoot();
    const externalRepo = path.join(root, "external");
    const workspacesRoot = path.join(root, "runs");
    fs.mkdirSync(externalRepo);
    runGit(["init", "-b", "main"], externalRepo);
    writeFile(externalRepo, "tracked.txt", "committed\n");
    runGit(["add", "--", "tracked.txt"], externalRepo);
    runGit(["-c", "user.name=Fixture User", "-c", "user.email=fixture@example.test", "commit", "-m", "seed"], externalRepo);
    writeFile(externalRepo, "tracked.txt", "user's uncommitted edit\n");
    writeFile(externalRepo, "untracked.txt", "user's untracked file\n");
    const statusBefore = runGit(["status", "--porcelain", "--untracked-files=all"], externalRepo);
    const trackedBefore = fs.readFileSync(path.join(externalRepo, "tracked.txt"), "utf8");
    const untrackedBefore = fs.readFileSync(path.join(externalRepo, "untracked.txt"), "utf8");

    const manager = createWorkspaceManager({ projectRoot, workspacesRoot });
    const workspace = await manager.prepareWorkspace({
      runId: "external-run",
      target: { kind: "external_repo", targetId: "external", repoPath: externalRepo },
    });
    writeFile(workspace.workspacePath, "tracked.txt", "workspace-only edit\n");
    writeFile(workspace.workspacePath, "workspace-only.txt", "isolated\n");
    manager.cleanupWorkspace("external-run");

    expect(fs.readFileSync(path.join(externalRepo, "tracked.txt"), "utf8")).toBe(trackedBefore);
    expect(fs.readFileSync(path.join(externalRepo, "untracked.txt"), "utf8")).toBe(untrackedBefore);
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], externalRepo)).toBe(statusBefore);
    expect(fs.existsSync(path.join(externalRepo, "workspace-only.txt"))).toBe(false);
  });

  test("workspace policy rejects traversal, forbidden segments, prefix escapes, and external symlinks", () => {
    const root = tempRoot();
    const workspaceRoot = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    fs.mkdirSync(workspaceRoot);
    fs.mkdirSync(outside);
    writeFile(workspaceRoot, "src/ok.js", "ok\n");
    writeFile(outside, "secret.txt", "secret\n");
    fs.symlinkSync(outside, path.join(workspaceRoot, "linked-outside"), "dir");

    const policy = createWorkspacePolicy({ workspaceRoot, writablePrefixes: ["src"] });
    for (const relativePath of [
      "../outside",
      "..\\outside",
      "/etc/passwd",
      ".git/config",
      ".env",
      ".env.example",
      "key/minimax.json",
      "config/settings.json",
      "src2/file.js",
      "linked-outside/secret.txt",
    ]) {
      expect(() => assertPathInWorkspace({ workspaceRoot, relativePath, mode: "write", policy })).toThrow(expect.objectContaining({
        code: "SCOPE_DENIED",
        statusCode: 403,
      }));
    }
    expect(assertPathInWorkspace({ workspaceRoot, relativePath: "src/new.js", mode: "write", policy })).toMatchObject({
      relativePath: "src/new.js",
      absolutePath: path.join(workspaceRoot, "src/new.js"),
    });
  });

  test("validates run ids and rejects existing run directories", async () => {
    const root = tempRoot();
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot: path.join(root, "runs") });
    const target = resolveTarget({ projectRoot, env: {} });
    await expect(manager.prepareWorkspace({ runId: "../bad", target })).rejects.toMatchObject({ code: "INVALID_RUN_ID" });
    const workspace = await manager.prepareWorkspace({ runId: "valid-run", target });
    await expect(manager.prepareWorkspace({ runId: "valid-run", target })).rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
    manager.cleanupWorkspace("valid-run");
    expect(fs.existsSync(workspace.workspacePath)).toBe(false);
  });
});
