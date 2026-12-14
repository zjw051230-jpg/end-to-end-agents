const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function notFound(targetPath, source) {
  const error = new Error(`Target repository was not found: ${targetPath}`);
  error.code = "TARGET_REPO_NOT_FOUND";
  error.statusCode = 400;
  error.details = { targetPath, source };
  return error;
}

function isDirectory(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveTarget({ config, env = process.env, projectRoot, explicitTargetPath, requestedPath, requestedKind } = {}) {
  const root = path.resolve(projectRoot || (config && config.projectRoot) || path.resolve(__dirname, "../../../.."));
  const hasPath = explicitTargetPath !== undefined || requestedPath !== undefined;
  const selectedPath = requestedPath !== undefined ? requestedPath : explicitTargetPath;
  if (requestedKind === "patchboard") return builtinTarget(root);
  let configuredPath;
  let source;

  if (hasPath) {
    source = "explicitTargetPath";
    if (typeof selectedPath !== "string" || selectedPath.trim() === "") {
      throw notFound(String(selectedPath), source);
    }
    configuredPath = selectedPath;
  } else if (env && env.TARGET_REPO_PATH) {
    configuredPath = env.TARGET_REPO_PATH;
    source = "env.TARGET_REPO_PATH";
  } else if (env && env.CONDUIT_REPO_PATH) {
    const legacyPath = path.resolve(root, env.CONDUIT_REPO_PATH);
    if (fs.existsSync(legacyPath) && isDirectory(legacyPath)) {
      configuredPath = env.CONDUIT_REPO_PATH;
      source = "env.CONDUIT_REPO_PATH";
    }
  } else if (config && config.targetRepoExplicit === true) {
    configuredPath = config.targetRepoPath || config.conduitRepoPath;
    source = config.targetRepoPath ? "config.targetRepoPath" : "config.conduitRepoPath";
    const missingLegacy = config.targetRepoSource === "legacy" && (!configuredPath || !isDirectory(path.resolve(root, configuredPath)));
    if (missingLegacy) configuredPath = undefined;
    if (!configuredPath && !missingLegacy) {
      throw notFound(path.resolve(root, ""), source);
    }
  }

  if (configuredPath !== undefined) {
    const resolvedPath = path.resolve(root, String(configuredPath));
    if (!fs.existsSync(resolvedPath) || !isDirectory(resolvedPath)) {
      throw notFound(resolvedPath, source);
    }
    try {
      const canonical = fs.realpathSync(resolvedPath);
      const top = execFileSync("git", ["-C", canonical, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      execFileSync("git", ["-C", canonical, "rev-parse", "--verify", "HEAD"], { stdio: "ignore" });
      if (fs.realpathSync(top) !== canonical) throw new Error("not repository root");
    } catch { throw notFound(resolvedPath, source); }
    const displayName = path.basename(resolvedPath);
    return {
      kind: "external_repo",
      targetId: displayName,
      repoPath: resolvedPath,
      displayName,
      source,
    };
  }

  return builtinTarget(root);
}

function builtinTarget(root) {
  const fixturePath = path.resolve(root, "fixtures/patchboard");
  if (!fs.existsSync(fixturePath) || !isDirectory(fixturePath)) {
    throw notFound(fixturePath, "builtin");
  }
  return {
    kind: "builtin_fixture",
    targetId: "patchboard",
    fixturePath,
    displayName: "Patchboard",
    source: "builtin",
  };
}

module.exports = { resolveTarget };
