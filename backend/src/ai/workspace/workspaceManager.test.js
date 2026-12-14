const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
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

function runBootstrapProcess(fixturePathForChild, bootstrapDir) {
  const modulePath = path.join(projectRoot, "backend/src/ai/workspace/fixtureBootstrap.js");
  const script = `const { ensureBootstrapRepo } = require(${JSON.stringify(modulePath)}); ensureBootstrapRepo({ fixturePath: process.argv[1], bootstrapDir: process.argv[2] }).then((result) => process.stdout.write(JSON.stringify(result))).catch((error) => { process.stderr.write(error.stack || String(error)); process.exit(1); });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, fixturePathForChild, bootstrapDir], {
      cwd: projectRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`Bootstrap child exited with ${code}: ${stderr}`));
      else {
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      }
    });
  });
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

  test("does not fall back when TARGET_REPO_PATH points to a missing path", () => {
    const variable = "TARGET_REPO_PATH";
    const missingPath = path.join(tempRoot(), "not-a-repository");
    expect(() => resolveTarget({ projectRoot, env: { [variable]: missingPath } })).toThrow(expect.objectContaining({
      code: "TARGET_REPO_NOT_FOUND",
      statusCode: 400,
      details: { targetPath: missingPath, source: `env.${variable}` },
    }));
  });

  test("falls back for missing legacy target and allows explicit Patchboard selection", () => {
    const missingPath = path.join(tempRoot(), "missing-legacy");
    expect(resolveTarget({ projectRoot, env: { CONDUIT_REPO_PATH: missingPath } })).toMatchObject({ targetId: "patchboard", kind: "builtin_fixture" });
    expect(resolveTarget({ projectRoot, env: {}, requestedKind: "patchboard" })).toMatchObject({ targetId: "patchboard", kind: "builtin_fixture" });
    expect(() => resolveTarget({ projectRoot, env: {}, explicitTargetPath: "patchboard" })).toThrow(expect.objectContaining({ code: "TARGET_REPO_NOT_FOUND" }));
  });

  test("rejects blank explicit targets", () => {
    for (const explicitTargetPath of ["", "   "]) {
      expect(() => resolveTarget({
        projectRoot,
        env: { TARGET_REPO_PATH: fixturePath },
        explicitTargetPath,
      })).toThrow(expect.objectContaining({
        code: "TARGET_REPO_NOT_FOUND",
        statusCode: 400,
        details: { targetPath: explicitTargetPath, source: "explicitTargetPath" },
      }));
    }
  });

  test("supports config based explicit targets and direct path precedence", () => {
    const externalPath = tempRoot();
    execFileSync("git", ["init", externalPath], { stdio: "ignore" });
    execFileSync("git", ["-C", externalPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial"], { stdio: "ignore" });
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
    const firstBootstrapDir = path.join(firstRoot, "bootstrap");
    const first = await ensureBootstrapRepo({ fixturePath, bootstrapDir: firstBootstrapDir });
    const second = await ensureBootstrapRepo({ fixturePath, bootstrapDir: path.join(secondRoot, "bootstrap") });

    expect(first.commitCount).toBe(4);
    expect(first.branch).toBe("main");
    expect(first.baseCommit).toBe(second.baseCommit);
    expect(first.fingerprint).toBe(computeFixtureFingerprint(fixturePath));
    expect(runGit(["rev-list", "--count", "HEAD"], first.repoPath)).toBe("4");
    expect(runGit(["status", "--porcelain"], first.repoPath)).toBe("");
    expect(fs.existsSync(path.join(fixturePath, ".git"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(`${firstBootstrapDir}.fingerprint`, "utf8"))).toMatchObject({
      fingerprint: first.fingerprint,
      baseCommit: first.baseCommit,
    });

    const reused = await ensureBootstrapRepo({ fixturePath, bootstrapDir: firstBootstrapDir });
    expect(reused.baseCommit).toBe(first.baseCommit);
  });

  test("rebuilds a rewritten bootstrap", async () => {
    const root = tempRoot();
    const bootstrapDir = path.join(root, "bootstrap");
    const first = await ensureBootstrapRepo({ fixturePath, bootstrapDir });
    runGit([
      "-c", "user.name=Rewritten Bootstrap",
      "-c", "user.email=rewritten@example.test",
      "commit", "--amend", "--no-edit", "--allow-empty",
    ], first.repoPath);
    const rewrittenHead = runGit(["rev-parse", "HEAD"], first.repoPath);
    expect(rewrittenHead).not.toBe(first.baseCommit);

    const rebuilt = await ensureBootstrapRepo({ fixturePath, bootstrapDir });
    expect(rebuilt.baseCommit).toBe(first.baseCommit);
    expect(rebuilt.repoPath).not.toBe(first.repoPath);
    expect(runGit(["rev-parse", "HEAD"], rebuilt.repoPath)).toBe(rebuilt.baseCommit);
  });

  test("publishes one bootstrap across processes", async () => {
    const root = tempRoot();
    const bootstrapDir = path.join(root, "bootstrap");
    const results = await Promise.all(Array.from({ length: 4 }, () => runBootstrapProcess(fixturePath, bootstrapDir)));

    expect(new Set(results.map((result) => result.baseCommit)).size).toBe(1);
    expect(new Set(results.map((result) => result.repoPath)).size).toBe(1);
    expect(results.every((result) => result.commitCount === 4)).toBe(true);
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], results[0].repoPath)).toBe("");
    expect(fs.readdirSync(`${bootstrapDir}.generations`).filter((name) => !name.startsWith("."))).toHaveLength(1);
  }, 30000);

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
      absolutePath: path.join(fs.realpathSync(workspaceRoot), "src/new.js"),
    });
  });

  test("enforces policy on canonical paths", () => {
    const root = tempRoot();
    const workspaceRoot = path.join(root, "workspace");
    fs.mkdirSync(path.join(workspaceRoot, "allowed"), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, "restricted"), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, "synthetic-protected"), { recursive: true });
    fs.symlinkSync("../restricted", path.join(workspaceRoot, "allowed", "restricted-alias"), "dir");
    fs.symlinkSync("../synthetic-protected", path.join(workspaceRoot, "allowed", "protected-alias"), "dir");
    fs.symlinkSync("../synthetic-protected/missing-target", path.join(workspaceRoot, "allowed", "dangling-protected"), "dir");

    const policy = createWorkspacePolicy({
      workspaceRoot,
      writablePrefixes: ["allowed"],
      forbiddenSegments: [".git", "node_modules", ".env", ".env.local", "key", "synthetic-protected"],
    });
    for (const relativePath of [
      "allowed/restricted-alias/new-file.txt",
      "allowed/protected-alias/new-file.txt",
      "allowed/dangling-protected/new-file.txt",
    ]) {
      expect(() => assertPathInWorkspace({ workspaceRoot, relativePath, mode: "write", policy })).toThrow(expect.objectContaining({
        code: "SCOPE_DENIED",
        statusCode: 403,
      }));
    }
    expect(assertPathInWorkspace({ workspaceRoot, relativePath: "allowed/new-file.txt", mode: "write", policy }).relativePath)
      .toBe("allowed/new-file.txt");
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

  test("preserves the winner of a duplicate run", async () => {
    const root = tempRoot();
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot: path.join(root, "runs") });
    const target = resolveTarget({ projectRoot, env: {} });
    const winnerPromise = manager.prepareWorkspace({ runId: "duplicate-run", target });
    await expect(manager.prepareWorkspace({ runId: "duplicate-run", target })).rejects.toMatchObject({
      code: "WORKSPACE_ALREADY_EXISTS",
    });

    const winner = await winnerPromise;
    expect(fs.existsSync(winner.workspacePath)).toBe(true);
    expect(manager.getWorkspace("duplicate-run")).toMatchObject({ ownershipToken: winner.ownershipToken });
    expect(runGit(["rev-parse", "HEAD"], winner.workspacePath)).toBe(winner.baseCommit);
    expect(manager.cleanupWorkspace("duplicate-run")).toBe(true);
  });

  test("preserves unmanaged directories during cleanup", async () => {
    const root = tempRoot();
    const workspacesRoot = path.join(root, "runs");
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot });
    const unmanagedPath = path.join(workspacesRoot, "unmanaged-run");
    writeFile(unmanagedPath, "keep.txt", "unmanaged data\n");
    expect(() => manager.cleanupWorkspace("unmanaged-run")).toThrow(expect.objectContaining({
      code: "WORKSPACE_OWNERSHIP_REQUIRED",
      statusCode: 403,
    }));
    expect(fs.readFileSync(path.join(unmanagedPath, "keep.txt"), "utf8")).toBe("unmanaged data\n");

    const target = resolveTarget({ projectRoot, env: {} });
    const managed = await manager.prepareWorkspace({ runId: "replaced-run", target });
    fs.rmSync(managed.workspacePath, { recursive: true, force: true });
    writeFile(managed.workspacePath, "replacement.txt", "preserve replacement\n");
    expect(() => manager.cleanupWorkspace("replaced-run")).toThrow(expect.objectContaining({ code: "WORKSPACE_OWNERSHIP_REQUIRED" }));
    expect(fs.readFileSync(path.join(managed.workspacePath, "replacement.txt"), "utf8")).toBe("preserve replacement\n");
  });

  test("ownership verification rejects redirected workspace paths and symlinked markers", async () => {
    const root = tempRoot();
    const workspacesRoot = path.join(root, "runs");
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot });
    const target = resolveTarget({ projectRoot, env: {} });

    const redirected = await manager.prepareWorkspace({ runId: "redirected-run", target });
    const outside = path.join(root, "redirected-outside");
    fs.renameSync(redirected.workspacePath, outside);
    fs.symlinkSync(outside, redirected.workspacePath, "dir");
    expect(() => manager.verifyWorkspaceOwnership({ runId: "redirected-run", workspace: redirected }))
      .toThrow(expect.objectContaining({ code: "WORKSPACE_OWNERSHIP_REQUIRED" }));

    const marked = await manager.prepareWorkspace({ runId: "symlink-marker", target });
    const markerPath = path.join(marked.workspacePath, marked.ownershipMarker);
    fs.unlinkSync(markerPath);
    const markerTarget = path.join(root, "marker-target.json");
    fs.writeFileSync(markerTarget, JSON.stringify({ runId: marked.runId, ownershipToken: marked.ownershipToken }));
    fs.symlinkSync(markerTarget, markerPath);
    expect(() => manager.verifyWorkspaceOwnership({ runId: "symlink-marker", workspace: marked }))
      .toThrow(expect.objectContaining({ code: "WORKSPACE_OWNERSHIP_REQUIRED" }));
  });
});
