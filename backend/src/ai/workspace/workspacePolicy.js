const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_FORBIDDEN_SEGMENTS = [".git", "node_modules", ".env", ".env.local", "key"];

function scopeDenied(message) {
  const error = new Error(message || "Path is outside the permitted workspace scope");
  error.code = "SCOPE_DENIED";
  error.statusCode = 403;
  return error;
}

function normalizeRelativePath(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw scopeDenied("A non-empty workspace relative path is required");
  }
  if (relativePath.includes("\0")) throw scopeDenied("Null bytes are not allowed in workspace paths");

  const slashPath = relativePath.replace(/\\/g, "/");
  if (path.isAbsolute(relativePath) || path.posix.isAbsolute(slashPath) || path.win32.isAbsolute(relativePath)
    || /^[A-Za-z]:/.test(relativePath) || slashPath.startsWith("//")) {
    throw scopeDenied("Absolute paths are not allowed in a workspace scope");
  }
  const inputSegments = slashPath.split("/");
  if (inputSegments.includes("..")) throw scopeDenied("Parent traversal is not allowed in a workspace scope");
  const normalized = path.posix.normalize(slashPath);
  if (normalized === ".." || normalized.startsWith("../")) throw scopeDenied("Parent traversal is not allowed in a workspace scope");
  return normalized;
}

function isForbidden(relativePath, forbiddenSegments) {
  const segments = relativePath === "." ? [] : relativePath.split("/");
  return segments.some((segment) => forbiddenSegments.has(segment) || segment.startsWith(".env."));
}

function createWorkspacePolicy({ workspaceRoot, writablePrefixes, forbiddenSegments } = {}) {
  if (!workspaceRoot) throw scopeDenied("workspaceRoot is required");
  const forbidden = forbiddenSegments === undefined ? DEFAULT_FORBIDDEN_SEGMENTS : forbiddenSegments;
  if (!Array.isArray(forbidden)) throw scopeDenied("forbiddenSegments must be an array");
  const normalizedForbidden = new Set(forbidden.map((segment) => {
    if (typeof segment !== "string" || !segment || segment.includes("/") || segment.includes("\\")) {
      throw scopeDenied("forbiddenSegments must contain path segment names");
    }
    return segment;
  }));

  let normalizedPrefixes = null;
  if (writablePrefixes !== undefined) {
    if (!Array.isArray(writablePrefixes)) throw scopeDenied("writablePrefixes must be an array");
    normalizedPrefixes = writablePrefixes.map((prefix) => {
      const normalized = normalizeRelativePath(prefix);
      if (normalized === "." || isForbidden(normalized, normalizedForbidden)) {
        throw scopeDenied("Writable prefixes cannot include the workspace root or forbidden paths");
      }
      return normalized;
    });
  }

  return {
    workspaceRoot: path.resolve(workspaceRoot),
    writablePrefixes: normalizedPrefixes,
    forbiddenSegments: normalizedForbidden,
  };
}

function pathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pathInsideOrEqual(root, candidate) {
  return candidate === root || pathInside(root, candidate);
}

function assertPolicyPath(relativePath, mode, activePolicy) {
  if (isForbidden(relativePath, activePolicy.forbiddenSegments)) {
    throw scopeDenied("Path contains a forbidden workspace segment");
  }
  if (mode === "write" && activePolicy.writablePrefixes) {
    const candidateSegments = relativePath === "." ? [] : relativePath.split("/");
    const writable = activePolicy.writablePrefixes.some((prefix) => {
      const prefixSegments = prefix.split("/");
      return prefixSegments.length <= candidateSegments.length
        && prefixSegments.every((segment, index) => candidateSegments[index] === segment);
    });
    if (!writable) throw scopeDenied("Write is outside the configured writable prefixes");
  }
}

function canonicalizeWorkspacePath(realRoot, normalizedPath) {
  let pending = normalizedPath === "." ? [] : normalizedPath.split("/");
  let current = realRoot;
  let symlinkCount = 0;

  while (pending.length) {
    const component = pending.shift();
    if (!component || component === ".") continue;
    if (component === "..") throw scopeDenied("Parent traversal is not allowed in a workspace scope");
    const candidate = path.resolve(current, component);
    if (!pathInsideOrEqual(realRoot, candidate)) {
      throw scopeDenied("A workspace path resolves outside the workspace root");
    }

    let componentStats;
    try {
      componentStats = fs.lstatSync(candidate);
    } catch (error) {
      if (!error || !["ENOENT", "ENOTDIR"].includes(error.code)) {
        throw scopeDenied("Workspace path could not be resolved safely");
      }
      const unresolvedTarget = path.resolve(candidate, ...pending);
      if (!pathInsideOrEqual(realRoot, unresolvedTarget)) {
        throw scopeDenied("Unresolved workspace path escapes the workspace root");
      }
      return unresolvedTarget;
    }

    if (componentStats.isSymbolicLink()) {
      symlinkCount += 1;
      if (symlinkCount > 40) throw scopeDenied("Workspace symlink chain is too deep");
      let linkTarget;
      try {
        linkTarget = fs.readlinkSync(candidate);
      } catch {
        throw scopeDenied("Workspace symlink could not be inspected safely");
      }
      const resolvedLink = path.isAbsolute(linkTarget)
        ? path.resolve(linkTarget)
        : path.resolve(path.dirname(candidate), linkTarget);
      if (!pathInsideOrEqual(realRoot, resolvedLink)) {
        throw scopeDenied("A workspace symlink resolves outside the workspace root");
      }
      const linkRelative = path.relative(realRoot, resolvedLink);
      pending = (linkRelative ? linkRelative.split(path.sep) : []).concat(pending);
      current = realRoot;
      continue;
    }

    let realCandidate;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      throw scopeDenied("Workspace path could not be resolved safely");
    }
    if (!pathInsideOrEqual(realRoot, realCandidate)) {
      throw scopeDenied("Resolved workspace target is outside the workspace root");
    }
    if (pending.length && !fs.statSync(realCandidate).isDirectory()) {
      throw scopeDenied("A workspace path component is not a directory");
    }
    current = realCandidate;
  }

  return current;
}

function assertPathInWorkspace({ workspaceRoot, relativePath, mode = "read", policy } = {}) {
  const normalized = normalizeRelativePath(relativePath);
  const requestedRoot = workspaceRoot || (policy && policy.workspaceRoot);
  if (!requestedRoot) throw scopeDenied("workspaceRoot is required");
  const root = path.resolve(requestedRoot);
  const activePolicy = policy || createWorkspacePolicy({ workspaceRoot: root });
  if (activePolicy.workspaceRoot && path.resolve(activePolicy.workspaceRoot) !== root) {
    throw scopeDenied("Workspace policy does not match the requested workspace root");
  }
  if (mode !== "read" && mode !== "write") throw scopeDenied("Workspace mode must be read or write");
  assertPolicyPath(normalized, mode, activePolicy);

  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
    if (!fs.statSync(realRoot).isDirectory()) throw new Error("not a directory");
  } catch {
    throw scopeDenied("Workspace root must exist");
  }
  const absolutePath = canonicalizeWorkspacePath(realRoot, normalized);
  const canonicalRelativePath = path.relative(realRoot, absolutePath).split(path.sep).join("/") || ".";
  assertPolicyPath(canonicalRelativePath, mode, activePolicy);

  let targetExists = true;
  try {
    fs.lstatSync(absolutePath);
  } catch (error) {
    if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) targetExists = false;
    else throw scopeDenied("Workspace target could not be inspected safely");
  }

  if (targetExists) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(absolutePath);
    } catch {
      throw scopeDenied("Workspace target could not be resolved safely");
    }
    const rootListing = normalized === "." && canonicalRelativePath === "." && mode === "read" && realTarget === realRoot;
    if (!rootListing && !pathInside(realRoot, realTarget)) {
      throw scopeDenied("Resolved workspace target is outside the workspace root");
    }
  } else if (!pathInside(realRoot, absolutePath)) {
    throw scopeDenied("Unresolved workspace target is outside the workspace root");
  }

  return { absolutePath, relativePath: normalized };
}

module.exports = { createWorkspacePolicy, assertPathInWorkspace };
