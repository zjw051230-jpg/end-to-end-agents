const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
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

function numberedExcerpt(content, startLine = 1, maxLines = 30, maxChars = 1400) {
  const lines = content.slice(0, 1024 * 1024).split(/\r?\n/);
  const center = Math.max(0, Math.min(lines.length - 1, startLine - 1));
  const selected = [center];
  const rowText = (index) => `${index + 1}: ${lines[index]}`;
  let used = Math.min(maxChars, rowText(center).length);
  for (let distance = 1; selected.length < maxLines && distance < lines.length; distance += 1) {
    for (const index of [center - distance, center + distance]) {
      if (index < 0 || index >= lines.length) continue;
      const cost = Math.min(maxChars, rowText(index).length) + 1;
      if (used + cost > maxChars) continue;
      selected.push(index); used += cost;
      if (selected.length >= maxLines) break;
    }
    if (center - distance < 0 && center + distance >= lines.length) break;
  }
  const rendered = new Map();
  const centerRow = rowText(center).slice(0, maxChars);
  rendered.set(center, centerRow);
  let remaining = maxChars - centerRow.length;
  for (const index of selected.filter((value) => value !== center).sort((a, b) => Math.abs(a - center) - Math.abs(b - center))) {
    if (remaining <= 1) break;
    const row = rowText(index).slice(0, remaining - 1);
    rendered.set(index, row);
    remaining -= row.length + 1;
  }
  return [...rendered.keys()].sort((a, b) => a - b).map((index) => rendered.get(index)).join("\n");
}

function closestMatch(content, target, bounds = {}) {
  const tokens = [...new Set(target.slice(0, 4000).split(/\r?\n/).map((line) => line.trim()).filter(Boolean))].slice(0, 32);
  const rawLines = content.slice(0, 1024 * 1024).split(/\r?\n/);
  const desired = Number.isInteger(bounds.startLine) ? bounds.startLine : 1;
  const first = Math.max(0, Math.min(rawLines.length - 5000, desired - 1 - 2500));
  const lines = rawLines.slice(first, first + 5000);
  let bestStart = 1;
  let bestScore = -1;
  const windowSize = Math.max(1, Math.min(30, tokens.length || 5));
  const firstScan = Number.isInteger(bounds.startLine) ? Math.max(0, bounds.startLine - first - 1) : 0;
  const lastScan = Number.isInteger(bounds.endLine) ? Math.min(lines.length, bounds.endLine - first) : lines.length;
  for (let start = firstScan; start < Math.max(firstScan + 1, lastScan); start += 1) {
    const window = lines.slice(start, start + windowSize).join("\n").slice(0, 12000).toLowerCase();
    let score = 0;
    for (const token of tokens) {
      const normalized = token.toLowerCase();
      if (window.includes(normalized)) score += Math.max(1, normalized.length);
      else for (const word of normalized.split(/\s+/).filter((part) => part.length > 3)) if (window.includes(word)) score += Math.min(word.length, 8) * 0.2;
    }
    if (score > bestScore) { bestScore = score; bestStart = start + first + 1; }
  }
  return { startLine: bestStart, endLine: bestStart + windowSize - 1, excerpt: numberedExcerpt(content, bestStart, 30, 1400) };
}

function nearestModuleType(workspaceRoot, relativePath) {
  const root = path.resolve(workspaceRoot);
  let directory = path.dirname(path.resolve(root, relativePath));
  while (directory === root || directory.startsWith(`${root}${path.sep}`)) {
    try { return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")).type === "module"; } catch { /* check parent */ }
    if (directory === root) break;
    directory = path.dirname(directory);
  }
  return false;
}

function syntaxFailure(workspaceRoot, relativePath, content, currentHash) {
  const extension = path.extname(relativePath).toLowerCase();
  if (extension === ".json") {
    try { JSON.parse(content); } catch (error) { return failed("SYNTAX_ERROR", `Edited JSON is invalid: ${error.message}`, { syntaxError: error.message, currentHash }); }
  } else if ([".js", ".cjs", ".mjs"].includes(extension)) {
    const moduleGrammar = extension === ".mjs" || (extension === ".js" && nearestModuleType(workspaceRoot, relativePath));
    let error;
    if (moduleGrammar) {
      const checked = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: content, encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 });
      if (checked.error || checked.status !== 0) error = checked.error || new Error(checked.stderr || "Invalid JavaScript module syntax");
    } else {
      try { new vm.Script(content, { filename: relativePath }); } catch (caught) { error = caught; }
      if (error && extension === ".js") {
        const moduleCheck = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: content, encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 });
        if (!moduleCheck.error && moduleCheck.status === 0) error = null;
      }
    }
    if (error) return failed("SYNTAX_ERROR", `Edited JavaScript has a syntax error: ${error.message}`, { syntaxError: error.message, line: Number(error.message.match(/:(\d+)(?::\d+)?/)?.[1]) || 1, currentHash });
  }
  return null;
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
    const stale = { currentHash: previousHash };
    const target = edits?.[0]?.target;
    if (lineCount(originalContent) <= 60) stale.currentExcerpt = numberedExcerpt(originalContent);
    else if (typeof target === "string" && target) stale.currentExcerpt = closestMatch(originalContent, target).excerpt;
    return failed("STALE_FILE", "The file changed since it was read; fetch its current hash before editing", stale);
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
      return failed("NO_MATCH", `Edit ${editIndex} did not match any text`, { editIndex, currentHash: previousHash, closestMatch: closestMatch(originalContent, edit.target, edit) });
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

  const syntaxError = syntaxFailure(workspaceRoot, resolved.pathInfo.relativePath, updatedContent, previousHash);
  if (syntaxError) return syntaxError;

  try {
    // Recheck both policy and hash immediately before publication.
    const latestPath = assertPathInWorkspace({ workspaceRoot, relativePath: resolved.pathInfo.relativePath, mode: "write", policy });
    const latestContent = fs.readFileSync(latestPath.absolutePath, "utf8");
    if (computeContentHash(latestContent) !== previousHash) {
      const stale = { currentHash: computeContentHash(latestContent) };
      if (lineCount(latestContent) <= 60) stale.currentExcerpt = numberedExcerpt(latestContent);
      else stale.currentExcerpt = closestMatch(latestContent, edits[0]?.target || "").excerpt;
      return failed("STALE_FILE", "The file changed while the edit was being prepared", stale);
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

  const syntaxError = syntaxFailure(workspaceRoot, resolved.pathInfo.relativePath, content, null);
  if (syntaxError) return syntaxError;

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
