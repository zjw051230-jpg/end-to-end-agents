const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { assertPathInWorkspace } = require("../workspace/workspacePolicy");

function computeContentHash(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function lineCount(content) {
  if (content.length === 0) return 0;
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

function failed(errorCode, message, extra = {}) {
  return { ok: false, errorCode, message, ...extra };
}

function resolveWritablePath(workspaceRoot, relativePath, policy) {
  try {
    return { pathInfo: assertPathInWorkspace({ workspaceRoot, relativePath, mode: "write", policy }) };
  } catch (error) {
    return { error: failed("SCOPE_DENIED", error.message || "Path is outside the permitted workspace scope") };
  }
}

function writeAtomically(absolutePath, content, { exclusive = false, mode } = {}) {
  const directory = path.dirname(absolutePath);
  const temporaryPath = path.join(directory, `.${path.basename(absolutePath)}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporaryPath, "wx", mode === undefined ? 0o600 : mode);
    fs.writeFileSync(descriptor, content, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    if (exclusive) {
      // A hard link makes publication atomic and fails if a destination appeared meanwhile.
      fs.linkSync(temporaryPath, absolutePath);
      fs.unlinkSync(temporaryPath);
    } else {
      fs.renameSync(temporaryPath, absolutePath);
    }
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* best effort cleanup */ }
    }
    try { fs.unlinkSync(temporaryPath); } catch { /* best effort cleanup */ }
    throw error;
  }
}

function lineForOffset(content, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (content.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function findMatches(content, target, edit) {
  const startLine = edit.startLine;
  const endLine = edit.endLine;
  if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) return { invalid: true };
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1)) return { invalid: true };
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) return { invalid: true };

  const matches = [];
  let from = 0;
  while (from <= content.length - target.length) {
    const index = content.indexOf(target, from);
    if (index < 0) break;
    const firstLine = lineForOffset(content, index);
    const lastLine = lineForOffset(content, index + target.length - 1);
    if ((startLine === undefined || firstLine >= startLine)
      && (endLine === undefined || lastLine <= endLine)) {
      matches.push({ index, line: firstLine });
    }
    from = index + 1;
  }
  return { matches };
}

function editFile({ workspaceRoot, relativePath, expectedHash, edits, policy } = {}) {
  const resolved = resolveWritablePath(workspaceRoot, relativePath, policy);
  if (resolved.error) return resolved.error;

  let originalContent;
  let originalStats;
  try {
    originalStats = fs.statSync(resolved.pathInfo.absolutePath);
    if (!originalStats.isFile()) return failed("FILE_NOT_FOUND", "The requested workspace file does not exist as a regular file");
    originalContent = fs.readFileSync(resolved.pathInfo.absolutePath, "utf8");
  } catch (error) {
    if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) {
      return failed("FILE_NOT_FOUND", "The requested workspace file does not exist");
    }
    return failed("FILE_READ_FAILED", error.message || "The requested workspace file could not be read");
  }

  if (!Array.isArray(edits) || edits.length === 0) return failed("INVALID_EDITS", "At least one edit is required");
  const previousHash = computeContentHash(originalContent);
  if (typeof expectedHash !== "string" || expectedHash !== previousHash) {
    return failed("STALE_FILE", "The file changed since it was read; fetch its current hash before editing", { currentHash: previousHash });
  }

  const resolvedEdits = [];
  for (let editIndex = 0; editIndex < edits.length; editIndex += 1) {
    const edit = edits[editIndex];
    if (!edit || typeof edit.target !== "string" || edit.target.length === 0
      || typeof edit.replacement !== "string") {
      return failed("INVALID_EDITS", "Each edit requires a non-empty target and a string replacement", { editIndex });
    }
    const result = findMatches(originalContent, edit.target, edit);
    if (result.invalid) return failed("INVALID_EDITS", "Edit line bounds must be positive 1-based lines with startLine no greater than endLine", { editIndex });
    if (result.matches.length === 0) {
      return failed("NO_MATCH", `Edit ${editIndex} did not match any text`, { editIndex });
    }
    if (result.matches.length > 1) {
      return failed("AMBIGUOUS_MATCH", `Edit ${editIndex} matched ${result.matches.length} locations`, {
        editIndex,
        matchCount: result.matches.length,
        matchLines: result.matches.map((match) => match.line),
      });
    }
    const match = result.matches[0];
    resolvedEdits.push({
      start: match.index,
      end: match.index + edit.target.length,
      replacement: edit.replacement,
      editIndex,
    });
  }

  const ascendingEdits = [...resolvedEdits].sort((left, right) => left.start - right.start || left.end - right.end);
  for (let index = 1; index < ascendingEdits.length; index += 1) {
    if (ascendingEdits[index].start < ascendingEdits[index - 1].end) {
      return failed("OVERLAPPING_EDITS", "Edit targets overlap in the original file snapshot", {
        editIndex: ascendingEdits[index].editIndex,
        overlappingEditIndex: ascendingEdits[index - 1].editIndex,
      });
    }
  }

  let updatedContent = originalContent;
  for (const edit of [...resolvedEdits].sort((left, right) => right.start - left.start || right.end - left.end)) {
    updatedContent = updatedContent.slice(0, edit.start)
      + edit.replacement
      + updatedContent.slice(edit.end);
  }

  try {
    // Recheck both policy and hash immediately before publication.
    const latestPath = assertPathInWorkspace({ workspaceRoot, relativePath: resolved.pathInfo.relativePath, mode: "write", policy });
    const latestContent = fs.readFileSync(latestPath.absolutePath, "utf8");
    if (computeContentHash(latestContent) !== previousHash) {
      return failed("STALE_FILE", "The file changed while the edit was being prepared", { currentHash: computeContentHash(latestContent) });
    }
    writeAtomically(latestPath.absolutePath, updatedContent, { mode: originalStats.mode & 0o777 });
  } catch (error) {
    if (error && error.code === "SCOPE_DENIED") return failed("SCOPE_DENIED", error.message);
    return failed("WRITE_FAILED", error.message || "The edited file could not be published atomically");
  }

  return {
    ok: true,
    relativePath: resolved.pathInfo.relativePath,
    previousHash,
    newHash: computeContentHash(updatedContent),
    appliedEdits: edits.length,
    linesBefore: lineCount(originalContent),
    linesAfter: lineCount(updatedContent),
  };
}

function createFile({ workspaceRoot, relativePath, content, policy } = {}) {
  const resolved = resolveWritablePath(workspaceRoot, relativePath, policy);
  if (resolved.error) return resolved.error;
  if (typeof content !== "string") return failed("INVALID_CONTENT", "File content must be a string");

  const absolutePath = resolved.pathInfo.absolutePath;
  try {
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    const latestPath = assertPathInWorkspace({ workspaceRoot, relativePath: resolved.pathInfo.relativePath, mode: "write", policy });
    if (fs.existsSync(latestPath.absolutePath)) return failed("FILE_EXISTS", "The requested workspace file already exists");
    writeAtomically(latestPath.absolutePath, content, { exclusive: true, mode: 0o644 });
  } catch (error) {
    if (error && error.code === "SCOPE_DENIED") return failed("SCOPE_DENIED", error.message);
    if (error && error.code === "EEXIST") return failed("FILE_EXISTS", "The requested workspace file already exists");
    return failed("WRITE_FAILED", error.message || "The new file could not be published atomically");
  }
  return {
    ok: true,
    relativePath: resolved.pathInfo.relativePath,
    newHash: computeContentHash(content),
    lineCount: lineCount(content),
  };
}

module.exports = { computeContentHash, editFile, createFile };
