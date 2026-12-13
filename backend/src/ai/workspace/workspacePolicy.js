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

function assertPathInWorkspace({ workspaceRoot, relativePath, mode = "read", policy } = {}) {
  const normalized = normalizeRelativePath(relativePath);
  const requestedRoot = workspaceRoot || (policy && policy.workspaceRoot);
  if (!requestedRoot) throw scopeDenied("workspaceRoot is required");
  const root = path.resolve(requestedRoot);
  const activePolicy = policy || createWorkspacePolicy({ workspaceRoot: root });
  if (activePolicy.workspaceRoot && path.resolve(activePolicy.workspaceRoot) !== root) {
    throw scopeDenied("Workspace policy does not match the requested workspace root");
  }

  if (isForbidden(normalized, activePolicy.forbiddenSegments)) {
    throw scopeDenied("Path contains a forbidden workspace segment");
  }
  if (mode !== "read" && mode !== "write") throw scopeDenied("Workspace mode must be read or write");
  if (mode === "write" && activePolicy.writablePrefixes) {
    const candidateSegments = normalized === "." ? [] : normalized.split("/");
    const writable = activePolicy.writablePrefixes.some((prefix) => {
      const prefixSegments = prefix.split("/");
      return prefixSegments.length <= candidateSegments.length
        && prefixSegments.every((segment, index) => candidateSegments[index] === segment);
    });
    if (!writable) throw scopeDenied("Write is outside the configured writable prefixes");
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    throw scopeDenied("Workspace root must exist");
  }
  const absolutePath = path.resolve(root, ...normalized.split("/").filter((segment) => segment !== "."));
  const components = normalized === "." ? [] : normalized.split("/");
  let current = root;
  let firstMissing = false;
  let currentRealPath = realRoot;

  for (let index = 0; index < components.length; index += 1) {
    const component = components[index];
    current = path.join(current, component);
    if (firstMissing) continue;
    let componentStats;
    try {
      componentStats = fs.lstatSync(current);
    } catch (error) {
      if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) {
        firstMissing = true;
        continue;
      }
      throw scopeDenied("Workspace path could not be resolved safely");
    }
    try {
      currentRealPath = fs.realpathSync(current);
      if (currentRealPath !== realRoot && !pathInside(realRoot, currentRealPath)) {
        throw scopeDenied("A workspace symlink resolves outside the workspace root");
      }
      if (index < components.length - 1 && !fs.statSync(current).isDirectory()) {
        throw scopeDenied("A workspace path component is not a directory");
      }
    } catch (error) {
      if (error && error.code === "SCOPE_DENIED") throw error;
      if (componentStats.isSymbolicLink()) {
        throw scopeDenied("A workspace symlink could not be resolved safely");
      }
      if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) {
        firstMissing = true;
        continue;
      }
      throw scopeDenied("Workspace path could not be resolved safely");
    }
  }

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
    const rootListing = normalized === "." && mode === "read" && realTarget === realRoot;
    if (!rootListing && !pathInside(realRoot, realTarget)) {
      throw scopeDenied("Resolved workspace target is outside the workspace root");
    }
  } else {
    let ancestor = path.dirname(absolutePath);
    while (true) {
      try {
        const realAncestor = fs.realpathSync(ancestor);
        if (realAncestor !== realRoot && !pathInside(realRoot, realAncestor)) {
          throw scopeDenied("Nearest existing workspace ancestor is outside the workspace root");
        }
        break;
      } catch (error) {
        if (error && error.code === "SCOPE_DENIED") throw error;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw scopeDenied("Workspace target has no safe existing ancestor");
        ancestor = parent;
      }
    }
  }

  return { absolutePath, relativePath: normalized };
}

module.exports = { createWorkspacePolicy, assertPathInWorkspace };
