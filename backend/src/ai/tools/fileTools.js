const fs = require("node:fs");
const path = require("node:path");
const { assertPathInWorkspace } = require("../workspace/workspacePolicy");
const { computeContentHash } = require("./editEngine");

function safePath(workspaceRoot, relativePath, mode, policy) {
  try {
    return assertPathInWorkspace({ workspaceRoot, relativePath, mode, policy });
  } catch (error) {
    return { error: { ok: false, errorCode: "SCOPE_DENIED", message: error.message || "Path is outside the permitted workspace scope" } };
  }
}

function forbiddenSegment(name, policy) {
  const forbidden = policy && policy.forbiddenSegments instanceof Set
    ? policy.forbiddenSegments
    : new Set([".git", "node_modules", ".env", ".env.local", "key"]);
  return forbidden.has(name) || name.startsWith(".env.");
}

function comparePaths(left, right) {
  return left.path.localeCompare(right.path, "en");
}

function listFiles({ workspaceRoot, relativePath = ".", depth = 3, limit = 100, offset = 0, policy } = {}) {
  const rootInfo = safePath(workspaceRoot, relativePath, "read", policy);
  if (rootInfo.error) return rootInfo.error;
  if (!Number.isInteger(depth) || depth < 0 || !Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) {
    return { ok: false, errorCode: "INVALID_ARGUMENTS", message: "depth, limit, and offset must be non-negative integers" };
  }
  let rootStats;
  try { rootStats = fs.statSync(rootInfo.absolutePath); } catch (error) {
    if (error && error.code === "ENOENT") return { ok: false, errorCode: "PATH_NOT_FOUND", message: "The requested workspace directory was not found" };
    return { ok: false, errorCode: "READ_FAILED", message: error.message };
  }
  if (!rootStats.isDirectory()) return { ok: false, errorCode: "NOT_A_DIRECTORY", message: "The requested workspace path is not a directory" };

  const entries = [];
  const visitedDirectories = new Set();
  const rootRelative = rootInfo.relativePath === "." ? "" : rootInfo.relativePath;
  function walk(absoluteDirectory, relativeDirectory, remainingDepth) {
    let realDirectory;
    try { realDirectory = fs.realpathSync(absoluteDirectory); } catch { return; }
    if (visitedDirectories.has(realDirectory)) return;
    visitedDirectories.add(realDirectory);
    let children;
    try { children = fs.readdirSync(absoluteDirectory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en")); } catch { return; }
    for (const child of children) {
      if (forbiddenSegment(child.name, policy)) continue;
      const childRelative = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
      const candidate = safePath(workspaceRoot, childRelative, "read", policy);
      if (candidate.error) continue;
      let stats;
      try { stats = fs.statSync(candidate.absolutePath); } catch { continue; }
      const type = stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other";
      entries.push({ path: childRelative, type });
      if (type === "directory" && remainingDepth > 1) walk(candidate.absolutePath, childRelative, remainingDepth - 1);
    }
  }
  if (depth > 0) walk(rootInfo.absolutePath, rootRelative, depth);
  entries.sort(comparePaths);
  const page = entries.slice(offset, offset + limit);
  return { ok: true, entries: page, total: entries.length, offset, limit, truncated: offset + page.length < entries.length };
}

function isBinary(buffer) {
  return buffer.includes(0);
}

function collectFiles(workspaceRoot, relativePath, policy) {
  const rootInfo = safePath(workspaceRoot, relativePath, "read", policy);
  if (rootInfo.error) return { error: rootInfo.error };
  let stats;
  try { stats = fs.statSync(rootInfo.absolutePath); } catch (error) {
    if (error && error.code === "ENOENT") return { error: { ok: false, errorCode: "PATH_NOT_FOUND", message: "The requested workspace path was not found" } };
    return { error: { ok: false, errorCode: "READ_FAILED", message: error.message } };
  }
  if (stats.isFile()) return { files: [{ absolutePath: rootInfo.absolutePath, relativePath: rootInfo.relativePath }] };
  if (!stats.isDirectory()) return { error: { ok: false, errorCode: "NOT_A_DIRECTORY", message: "The requested workspace path is not a file or directory" } };
  const files = [];
  const seenDirectories = new Set();
  function walk(dir, relativeDir) {
    let real;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seenDirectories.has(real)) return;
    seenDirectories.add(real);
    let children;
    try { children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en")); } catch { return; }
    for (const child of children) {
      if (forbiddenSegment(child.name, policy)) continue;
      const childRelative = relativeDir ? `${relativeDir}/${child.name}` : child.name;
      const candidate = safePath(workspaceRoot, childRelative, "read", policy);
      if (candidate.error) continue;
      let childStats;
      try { childStats = fs.statSync(candidate.absolutePath); } catch { continue; }
      if (childStats.isDirectory()) walk(candidate.absolutePath, childRelative);
      else if (childStats.isFile()) files.push({ absolutePath: candidate.absolutePath, relativePath: childRelative });
    }
  }
  const relativeDir = rootInfo.relativePath === "." ? "" : rootInfo.relativePath;
  walk(rootInfo.absolutePath, relativeDir);
  return { files: files.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "en")) };
}

function searchCode({ workspaceRoot, query, relativePath = ".", limit = 40, caseSensitive = false, policy } = {}) {
  if (typeof query !== "string" || query.length === 0) return { ok: false, errorCode: "INVALID_QUERY", message: "query must be a non-empty string" };
  if (!Number.isInteger(limit) || limit < 0) return { ok: false, errorCode: "INVALID_ARGUMENTS", message: "limit must be a non-negative integer" };
  const collected = collectFiles(workspaceRoot, relativePath, policy);
  if (collected.error) return collected.error;
  const needle = caseSensitive ? query : query.toLocaleLowerCase("en");
  const matches = [];
  let totalMatches = 0;
  for (const file of collected.files) {
    let buffer;
    try { buffer = fs.readFileSync(file.absolutePath); } catch { continue; }
    if (isBinary(buffer)) continue;
    const content = buffer.toString("utf8");
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const rawText = lines[index].endsWith("\r") ? lines[index].slice(0, -1) : lines[index];
      const haystack = caseSensitive ? rawText : rawText.toLocaleLowerCase("en");
      if (!haystack.includes(needle)) continue;
      totalMatches += 1;
      if (matches.length < limit) matches.push({ path: file.relativePath, line: index + 1, text: rawText });
    }
  }
  return { ok: true, query, matches, totalMatches, truncated: matches.length < totalMatches };
}

function readFile({ workspaceRoot, relativePath, startLine = 1, endLine, maxLines = 250, policy } = {}) {
  const fileInfo = safePath(workspaceRoot, relativePath, "read", policy);
  if (fileInfo.error) return fileInfo.error;
  if (!Number.isInteger(startLine) || startLine < 1 || (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1))
    || !Number.isInteger(maxLines) || maxLines < 0) {
    return { ok: false, errorCode: "INVALID_ARGUMENTS", message: "Line bounds and maxLines must be positive 1-based integers" };
  }
  let content;
  try {
    const stats = fs.statSync(fileInfo.absolutePath);
    if (!stats.isFile()) return { ok: false, errorCode: "NOT_A_FILE", message: "The requested workspace path is not a file" };
    content = fs.readFileSync(fileInfo.absolutePath, "utf8");
  } catch (error) {
    if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) return { ok: false, errorCode: "FILE_NOT_FOUND", message: "The requested workspace file was not found" };
    return { ok: false, errorCode: "READ_FAILED", message: error.message };
  }
  let lines = content.length === 0 ? [] : content.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  lines = lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  const totalLines = lines.length;
  const actualStart = Math.min(startLine, totalLines + 1);
  const requestedEnd = endLine === undefined ? totalLines : Math.min(endLine, totalLines);
  const actualEnd = Math.min(requestedEnd, actualStart + maxLines - 1);
  const selected = actualEnd >= actualStart ? lines.slice(actualStart - 1, actualEnd) : [];
  const numbered = selected.map((line, index) => `${actualStart + index}: ${line}`).join("\n");
  return {
    ok: true,
    relativePath: fileInfo.relativePath,
    contentHash: computeContentHash(content),
    totalLines,
    startLine: actualStart,
    endLine: actualEnd,
    truncated: actualEnd < requestedEnd,
    content: numbered,
  };
}

module.exports = { listFiles, searchCode, readFile };
