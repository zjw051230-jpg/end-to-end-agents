const crypto = require("node:crypto");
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

function pathEntryExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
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

function writeJsonAtomically(filePath, value, token) {
  const temporaryPath = `${filePath}.tmp-${token}`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function reserveRunId(metadataRoot, runId) {
  const reservationPath = path.join(metadataRoot, `.${runId}.reserve`);
  const token = crypto.randomUUID();
  let descriptor;
  try {
    descriptor = fs.openSync(reservationPath, "wx", 0o600);
    fs.writeSync(descriptor, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }));
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* already closed */ }
    }
    if (error && error.code === "EEXIST") {
      throw codedError(`Workspace already exists or is being prepared for run ${runId}`, "WORKSPACE_ALREADY_EXISTS", 409);
    }
    if (descriptor !== undefined) fs.rmSync(reservationPath, { force: true });
    throw error;
  }
  fs.closeSync(descriptor);

  return () => {
    try {
      const record = JSON.parse(fs.readFileSync(reservationPath, "utf8"));
      if (record.token === token) fs.unlinkSync(reservationPath);
    } catch {
      // A replaced reservation is not ours to remove.
    }
  };
}

function captureDirectoryIdentity(directoryPath) {
  const stats = fs.lstatSync(directoryPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw codedError("Workspace path is not an owned directory", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  return { dev: stats.dev, ino: stats.ino };
}

function identityMatches(directoryPath, identity) {
  try {
    const stats = fs.lstatSync(directoryPath);
    return stats.isDirectory() && !stats.isSymbolicLink() && stats.dev === identity.dev && stats.ino === identity.ino;
  } catch {
    return false;
  }
}

function removeDirectoryIfIdentityMatches(directoryPath, identity) {
  if (identity && identityMatches(directoryPath, identity)) {
    fs.rmSync(directoryPath, { recursive: true, force: true });
  }
}

function readJsonRecord(filePath) {
  const stats = fs.lstatSync(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) throw codedError("Workspace ownership metadata is not a regular file", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readOwnershipMetadata(metadataPath, runId, workspacePath) {
  let metadata;
  try {
    metadata = readJsonRecord(metadataPath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw codedError(`Workspace ${runId} has no ownership metadata`, "WORKSPACE_OWNERSHIP_REQUIRED", 403);
    }
    if (error && error.code === "WORKSPACE_OWNERSHIP_REQUIRED") throw error;
    throw codedError(`Workspace ${runId} ownership metadata is invalid`, "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  }
  if (metadata.runId !== runId
    || path.resolve(metadata.workspacePath || "") !== workspacePath
    || typeof metadata.ownershipToken !== "string"
    || !metadata.ownershipToken) {
    throw codedError(`Workspace ${runId} ownership metadata does not match its directory`, "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  }
  const expectedMarker = `.e2e-agent-owner-${metadata.ownershipToken}.json`;
  if (metadata.ownershipMarker !== expectedMarker) {
    throw codedError(`Workspace ${runId} ownership marker metadata is invalid`, "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  }
  return metadata;
}

function verifyOwnershipMarker(workspacePath, metadata) {
  const markerPath = path.join(workspacePath, metadata.ownershipMarker);
  let marker;
  try {
    marker = readJsonRecord(markerPath);
  } catch {
    throw codedError("Workspace ownership marker is missing or invalid", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  }
  if (marker.runId !== metadata.runId || marker.ownershipToken !== metadata.ownershipToken) {
    throw codedError("Workspace ownership marker does not match its metadata", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
  }
}

function createWorkspaceManager({ projectRoot, workspacesRoot } = {}) {
  const resolvedProjectRoot = path.resolve(projectRoot || path.resolve(__dirname, "../../../.."));
  const resolvedWorkspacesRoot = path.resolve(workspacesRoot || path.join(resolvedProjectRoot, "runtime-workspaces"));
  const metadataRoot = path.join(resolvedWorkspacesRoot, ".meta");

  function verifyWorkspaceOwnership({ runId, workspace } = {}) {
    validateRunId(runId);
    if (!workspace?.workspacePath) throw codedError("Workspace is unavailable", "WORKSPACE_UNAVAILABLE", 409);
    let realRoot; let realWorkspace;
    try { realRoot = fs.realpathSync(resolvedWorkspacesRoot); realWorkspace = fs.realpathSync(workspace.workspacePath); }
    catch { throw codedError("Workspace path cannot be resolved", "WORKSPACE_OWNERSHIP_REQUIRED", 403); }
    const pathStats = fs.lstatSync(workspace.workspacePath);
    const expectedWorkspace = path.join(realRoot, runId);
    if (!pathStats.isDirectory() || pathStats.isSymbolicLink() || !pathIsStrictlyInside(realRoot, realWorkspace)
      || realWorkspace !== expectedWorkspace) throw codedError("Workspace is outside its registered location", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
    const registered = readOwnershipMetadata(path.join(metadataRoot, `${runId}.json`), runId, path.resolve(workspace.workspacePath));
    if (path.resolve(registered.workspacePath) !== path.resolve(workspace.workspacePath)
      || (workspace.ownershipMarker && workspace.ownershipMarker !== registered.ownershipMarker)
      || (workspace.ownershipToken && workspace.ownershipToken !== registered.ownershipToken)
      || (workspace.baseCommit && workspace.baseCommit !== registered.baseCommit)
      || (workspace.branch && workspace.branch !== registered.branch)) {
      throw codedError("Workspace does not match its registered metadata", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
    }
    verifyOwnershipMarker(realWorkspace, registered);
    try {
      const gitRoot = fs.realpathSync(git(["rev-parse", "--show-toplevel"], realWorkspace));
      const branch = git(["branch", "--show-current"], realWorkspace);
      const baseCommit = git(["rev-parse", "--verify", "HEAD^{commit}"], realWorkspace);
      if (gitRoot !== realWorkspace || branch !== registered.branch || baseCommit !== registered.baseCommit) {
        throw new Error("Git workspace metadata mismatch");
      }
    } catch { throw codedError("Workspace Git ownership cannot be verified", "WORKSPACE_OWNERSHIP_REQUIRED", 403); }
    return registered;
  }

  async function prepareWorkspace({ runId, target, baseCommit } = {}) {
    validateRunId(runId);
    fs.mkdirSync(resolvedWorkspacesRoot, { recursive: true });
    fs.mkdirSync(metadataRoot, { recursive: true });
    const workspacePath = path.join(resolvedWorkspacesRoot, runId);
    const metadataPath = path.join(metadataRoot, `${runId}.json`);
    const releaseReservation = reserveRunId(metadataRoot, runId);
    const ownershipToken = crypto.randomUUID();
    const ownershipMarker = `.e2e-agent-owner-${ownershipToken}.json`;
    const temporaryWorkspacePath = path.join(resolvedWorkspacesRoot, `.prepare-${runId}-${ownershipToken}`);
    let temporaryIdentity = null;
    let workspaceIdentity = null;

    try {
      if (pathEntryExists(workspacePath) || pathEntryExists(metadataPath)) {
        throw codedError(`Workspace already exists for run ${runId}`, "WORKSPACE_ALREADY_EXISTS", 409);
      }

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
      fs.mkdirSync(temporaryWorkspacePath);
      temporaryIdentity = captureDirectoryIdentity(temporaryWorkspacePath);
      git(["clone", "--no-hardlinks", sourceRepoPath, temporaryWorkspacePath], resolvedWorkspacesRoot);
      git(["checkout", "-B", branch, resolvedBaseCommit], temporaryWorkspacePath);
      try {
        git(["remote", "remove", "origin"], temporaryWorkspacePath);
      } catch {
        if (git(["remote"], temporaryWorkspacePath).split(/\r?\n/).includes("origin")) {
          git(["config", "--local", "remote.origin.pushurl", "disabled://workspace"], temporaryWorkspacePath);
        }
      }

      fs.writeFileSync(path.join(temporaryWorkspacePath, ownershipMarker), JSON.stringify({ runId, ownershipToken }), { flag: "wx", mode: 0o600 });
      fs.mkdirSync(workspacePath);
      workspaceIdentity = captureDirectoryIdentity(workspacePath);
      fs.writeFileSync(path.join(workspacePath, ownershipMarker), JSON.stringify({ runId, ownershipToken }), { flag: "wx", mode: 0o600 });
      for (const entry of fs.readdirSync(temporaryWorkspacePath)) {
        if (entry === ownershipMarker) continue;
        fs.renameSync(path.join(temporaryWorkspacePath, entry), path.join(workspacePath, entry));
      }
      fs.rmSync(temporaryWorkspacePath, { recursive: true, force: true });
      temporaryIdentity = null;

      const metadata = {
        runId,
        workspacePath,
        sourceRepoPath,
        baseCommit: resolvedBaseCommit,
        branch,
        targetId: target.targetId,
        targetKind: target.kind,
        ownershipToken,
        ownershipMarker,
        createdAt: new Date().toISOString(),
      };
      writeJsonAtomically(metadataPath, metadata, ownershipToken);
      return metadata;
    } catch (error) {
      removeDirectoryIfIdentityMatches(temporaryWorkspacePath, temporaryIdentity);
      if (workspaceIdentity && identityMatches(workspacePath, workspaceIdentity)) {
        try {
          const cleanupMetadata = {
            runId,
            ownershipToken,
            ownershipMarker,
          };
          verifyOwnershipMarker(workspacePath, cleanupMetadata);
          removeDirectoryIfIdentityMatches(workspacePath, workspaceIdentity);
        } catch {
          // Preserve a directory if its ownership marker changed during failed preparation.
        }
      }
      throw error;
    } finally {
      releaseReservation();
    }
  }

  function getWorkspace(runId) {
    validateRunId(runId);
    const metadataPath = path.join(metadataRoot, `${runId}.json`);
    try {
      return readJsonRecord(metadataPath);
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
        return readJsonRecord(path.join(metadataRoot, name));
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  function cleanupWorkspace(runId) {
    validateRunId(runId);
    if (!pathEntryExists(resolvedWorkspacesRoot)) return true;
    fs.mkdirSync(metadataRoot, { recursive: true });
    const releaseReservation = reserveRunId(metadataRoot, runId);
    const workspacePath = path.join(resolvedWorkspacesRoot, runId);
    const metadataPath = path.join(metadataRoot, `${runId}.json`);
    const quarantinePath = path.join(resolvedWorkspacesRoot, `.cleanup-${runId}-${crypto.randomUUID()}`);
    let movedToQuarantine = false;

    try {
      if (!pathEntryExists(workspacePath)) {
        if (pathEntryExists(metadataPath)) {
          throw codedError(`Workspace ${runId} metadata has no matching directory`, "WORKSPACE_OWNERSHIP_REQUIRED", 403);
        }
        return true;
      }

      const metadata = readOwnershipMetadata(metadataPath, runId, workspacePath);
      const originalStats = fs.lstatSync(workspacePath);
      if (!originalStats.isDirectory() || originalStats.isSymbolicLink()) {
        throw codedError("Workspace cleanup target is not a verified directory", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
      }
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
      verifyOwnershipMarker(workspacePath, metadata);

      fs.renameSync(workspacePath, quarantinePath);
      movedToQuarantine = true;
      const movedStats = fs.lstatSync(quarantinePath);
      if (!movedStats.isDirectory() || movedStats.isSymbolicLink()
        || movedStats.dev !== originalStats.dev || movedStats.ino !== originalStats.ino) {
        throw codedError("Workspace directory changed during cleanup", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
      }
      verifyOwnershipMarker(quarantinePath, metadata);
      const latestMetadata = readOwnershipMetadata(metadataPath, runId, workspacePath);
      if (latestMetadata.ownershipToken !== metadata.ownershipToken) {
        throw codedError("Workspace metadata changed during cleanup", "WORKSPACE_OWNERSHIP_REQUIRED", 403);
      }

      fs.rmSync(quarantinePath, { recursive: true, force: true });
      movedToQuarantine = false;
      fs.unlinkSync(metadataPath);
      return true;
    } catch (error) {
      if (movedToQuarantine && pathEntryExists(quarantinePath) && !pathEntryExists(workspacePath)) {
        try { fs.renameSync(quarantinePath, workspacePath); } catch { /* preserve the quarantined directory */ }
      }
      throw error;
    } finally {
      releaseReservation();
    }
  }

  return {
    prepareWorkspace,
    getWorkspace,
    verifyWorkspaceOwnership,
    listWorkspaces,
    cleanupWorkspace,
  };
}

module.exports = { createWorkspaceManager };
