const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ensureBootstrapRepo } = require("./fixtureBootstrap");

function codedError(message, code, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function validateRunId(runId) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runId)) {
    throw codedError("runId must contain 1 to 64 letters, numbers, underscores, or hyphens and start with a letter or number", "INVALID_RUN_ID");
  }
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function pathIsStrictlyInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function normalizeSourceRepo(target) {
  if (!target || target.kind !== "external_repo" || !target.repoPath) {
    throw codedError("External target requires repoPath", "TARGET_REPO_INVALID", 400);
  }
  const repoPath = path.resolve(target.repoPath);
  try {
    if (!fs.statSync(repoPath).isDirectory()) throw new Error("not a directory");
    git(["rev-parse", "--verify", "HEAD^{commit}"], repoPath);
    return git(["rev-parse", "--show-toplevel"], repoPath);
  } catch {
    throw codedError(`Target is not a valid Git repository with a committed HEAD: ${repoPath}`, "TARGET_REPO_INVALID", 400);
  }
}

function createWorkspaceManager({ projectRoot, workspacesRoot } = {}) {
  const resolvedProjectRoot = path.resolve(projectRoot || path.resolve(__dirname, "../../../.."));
  const resolvedWorkspacesRoot = path.resolve(workspacesRoot || path.join(resolvedProjectRoot, "runtime-workspaces"));
  const metadataRoot = path.join(resolvedWorkspacesRoot, ".meta");

  async function prepareWorkspace({ runId, target, baseCommit } = {}) {
    validateRunId(runId);
    const workspacePath = path.join(resolvedWorkspacesRoot, runId);
    if (fs.existsSync(workspacePath)) throw codedError(`Workspace already exists for run ${runId}`, "WORKSPACE_ALREADY_EXISTS", 409);

    fs.mkdirSync(resolvedWorkspacesRoot, { recursive: true });
    let sourceRepoPath;
    if (target && target.kind === "builtin_fixture") {
      if (!target.fixturePath || !target.targetId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(target.targetId)) {
        throw codedError("Built-in target requires a fixturePath and a safe targetId", "TARGET_REPO_INVALID", 400);
      }
      const bootstrap = await ensureBootstrapRepo({
        fixturePath: target.fixturePath,
        bootstrapDir: path.join(resolvedWorkspacesRoot, ".bootstrap", target.targetId),
      });
      sourceRepoPath = bootstrap.repoPath;
    } else if (target && target.kind === "external_repo") {
      sourceRepoPath = normalizeSourceRepo(target);
    } else {
      throw codedError("Unsupported target kind", "TARGET_REPO_INVALID", 400);
    }

    let resolvedBaseCommit;
    try {
      const requestedCommit = baseCommit || git(["rev-parse", "--verify", "HEAD^{commit}"], sourceRepoPath);
      resolvedBaseCommit = git(["rev-parse", "--verify", "--end-of-options", `${requestedCommit}^{commit}`], sourceRepoPath);
    } catch {
      throw codedError("Requested baseCommit is not a commit in the source repository", "BASE_COMMIT_INVALID", 400);
    }

    const branch = `ai-run/${runId}`;
    fs.mkdirSync(resolvedWorkspacesRoot, { recursive: true });
    try {
      git(["clone", "--no-hardlinks", sourceRepoPath, workspacePath], resolvedWorkspacesRoot);
      git(["checkout", "-B", branch, resolvedBaseCommit], workspacePath);
      try {
        git(["remote", "remove", "origin"], workspacePath);
      } catch {
        if (git(["remote"], workspacePath).split(/\r?\n/).includes("origin")) {
          git(["config", "--local", "remote.origin.pushurl", "disabled://workspace"], workspacePath);
        }
      }

      const metadata = {
        runId,
        workspacePath,
        sourceRepoPath,
        baseCommit: resolvedBaseCommit,
        branch,
        targetId: target.targetId,
        targetKind: target.kind,
        createdAt: new Date().toISOString(),
      };
      fs.mkdirSync(metadataRoot, { recursive: true });
      const metadataPath = path.join(metadataRoot, `${runId}.json`);
      const temporaryMetadataPath = `${metadataPath}.tmp-${process.pid}`;
      fs.writeFileSync(temporaryMetadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporaryMetadataPath, metadataPath);
      return metadata;
    } catch (error) {
      fs.rmSync(workspacePath, { recursive: true, force: true });
      throw error;
    }
  }

  function getWorkspace(runId) {
    validateRunId(runId);
    const metadataPath = path.join(metadataRoot, `${runId}.json`);
    try {
      return JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  function listWorkspaces() {
    let files;
    try {
      files = fs.readdirSync(metadataRoot).filter((name) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/.test(name)).sort();
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
    return files.map((name) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(metadataRoot, name), "utf8"));
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  function cleanupWorkspace(runId) {
    validateRunId(runId);
    const workspacePath = path.join(resolvedWorkspacesRoot, runId);
    if (fs.existsSync(workspacePath)) {
      let realRoot;
      let realWorkspace;
      try {
        realRoot = fs.realpathSync(resolvedWorkspacesRoot);
        realWorkspace = fs.realpathSync(workspacePath);
      } catch {
        throw codedError("Workspace path could not be resolved safely", "WORKSPACE_SCOPE_DENIED", 403);
      }
      if (!pathIsStrictlyInside(realRoot, realWorkspace)) {
        throw codedError("Workspace cleanup target must be strictly inside workspacesRoot", "WORKSPACE_SCOPE_DENIED", 403);
      }
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
    fs.rmSync(path.join(metadataRoot, `${runId}.json`), { force: true });
    return true;
  }

  return {
    prepareWorkspace,
    getWorkspace,
    listWorkspaces,
    cleanupWorkspace,
  };
}

module.exports = { createWorkspaceManager };
