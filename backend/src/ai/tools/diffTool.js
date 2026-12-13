const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { assertPathInWorkspace } = require("../workspace/workspacePolicy");

function runGit(workspaceRoot, args) {
  const result = spawnSync("git", args, {
    cwd: workspaceRoot,
    shell: false,
    encoding: null,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      TZ: "UTC",
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error((result.stderr || Buffer.from("git command failed")).toString("utf8").trim());
    error.code = "GIT_COMMAND_FAILED";
    throw error;
  }
  return result.stdout || Buffer.alloc(0);
}

function runGitText(workspaceRoot, args) {
  return runGit(workspaceRoot, args).toString("utf8").trim();
}

function resolveBaseCommit(workspaceRoot, baseCommit) {
  if (typeof baseCommit !== "string" || baseCommit.length === 0 || baseCommit.startsWith("-")) {
    const error = new TypeError("baseCommit must be a non-option git revision");
    error.code = "INVALID_BASE_COMMIT";
    throw error;
  }
  try {
    return runGitText(workspaceRoot, ["rev-parse", "--verify", "--end-of-options", `${baseCommit}^{commit}`]);
  } catch (cause) {
    if (cause && cause.code === "INVALID_BASE_COMMIT") throw cause;
    const error = new Error("baseCommit must resolve to a commit");
    error.code = "INVALID_BASE_COMMIT";
    error.cause = cause;
    throw error;
  }
}

function normalizeFilters(paths) {
  if (paths === undefined || paths === null) return null;
  if (!Array.isArray(paths) || paths.some((item) => typeof item !== "string" || item.length === 0 || item.includes("\0") || path.isAbsolute(item) || item.split(/[\\/]/).includes(".."))) {
    throw new TypeError("paths must be an array of safe relative paths");
  }
  return [...new Set(paths.map((item) => item.replace(/\\/g, "/")))].sort();
}

function matchesFilter(filePath, filters) {
  if (!filters) return true;
  return filters.some((filter) => filePath === filter || filePath.startsWith(`${filter.replace(/\/$/, "")}/`));
}

function splitNul(buffer) {
  const values = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    if (index > start) values.push(buffer.subarray(start, index));
    start = index + 1;
  }
  if (start < buffer.length) values.push(buffer.subarray(start));
  return values;
}

function decodePath(pathBytes) {
  const decoded = pathBytes.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(pathBytes) ? decoded : null;
}

function displayPath(pathBytes) {
  const decoded = decodePath(pathBytes);
  return decoded === null ? `bytes:${pathBytes.toString("base64")}` : decoded;
}

function quoteGitPath(prefix, pathBytes) {
  const fullPath = Buffer.concat([Buffer.from(prefix, "ascii"), pathBytes]);
  const needsQuotes = fullPath.some((byte) => byte < 0x21 || byte > 0x7e || byte === 0x22 || byte === 0x5c);
  if (!needsQuotes) return fullPath.toString("ascii");

  let escaped = '"';
  for (const byte of fullPath) {
    if (byte === 0x22) escaped += '\\"';
    else if (byte === 0x5c) escaped += "\\\\";
    else if (byte >= 0x21 && byte <= 0x7e) escaped += String.fromCharCode(byte);
    else escaped += `\\${byte.toString(8).padStart(3, "0")}`;
  }
  return `${escaped}"`;
}

function absolutePathBuffer(workspaceRoot, relativePathBytes) {
  const rootBytes = Buffer.from(path.resolve(workspaceRoot));
  return Buffer.concat([rootBytes, Buffer.from(path.sep), relativePathBytes]);
}

function readWorkspaceEntry(absolutePath) {
  const stats = fs.lstatSync(absolutePath);
  if (stats.isSymbolicLink()) {
    return { stats, mode: "120000", bytes: fs.readlinkSync(absolutePath, { encoding: "buffer" }) };
  }
  if (stats.isFile()) {
    return { stats, mode: stats.mode & 0o111 ? "100755" : "100644", bytes: fs.readFileSync(absolutePath) };
  }
  if (stats.isDirectory()) return { stats, mode: "160000", bytes: Buffer.alloc(0) };
  const error = new Error("An untracked workspace entry is not a regular file or symlink");
  error.code = "UNSUPPORTED_WORKSPACE_ENTRY";
  throw error;
}

function isTextBuffer(buffer) {
  if (buffer.includes(0)) return false;
  return Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer);
}

function untrackedPatch(workspaceRoot, relativePathBytes, entry) {
  const quotedAPath = quoteGitPath("a/", relativePathBytes);
  const quotedBPath = quoteGitPath("b/", relativePathBytes);
  const modeLine = `new file mode ${entry.mode}\n`;
  const header = `diff --git ${quotedAPath} ${quotedBPath}\n${modeLine}`;
  const content = entry.bytes;
  if (!isTextBuffer(content)) {
    return `${header}Binary files /dev/null and ${quotedBPath} differ\n`;
  }

  const contentText = content.toString("utf8");
  const endsWithNewline = contentText.endsWith("\n");
  const lines = contentText.length === 0 ? [] : contentText.split("\n");
  if (endsWithNewline) lines.pop();
  let patch = `${header}--- /dev/null\n+++ ${quotedBPath}\n@@ -0,0 +1,${lines.length} @@\n`;
  for (let index = 0; index < lines.length; index += 1) {
    patch += `+${lines[index]}\n`;
    if (index === lines.length - 1 && !endsWithNewline) patch += "\\ No newline at end of file\n";
  }
  return patch;
}

function assertReadableFilters(workspaceRoot, filters, policy) {
  if (!filters) return;
  for (const relativePath of filters) {
    assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy });
  }
}

function isReadablePath(workspaceRoot, pathBytes, policy) {
  const relativePath = decodePath(pathBytes);
  if (relativePath === null) return false;
  try {
    assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy });
    return true;
  } catch {
    return false;
  }
}

function compareBuffers(left, right) {
  return Buffer.compare(left, right);
}

function updateFramed(hash, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  hash.update(length);
  hash.update(bytes);
}

function hashWorkspaceState(trackedMetadata, trackedEntries, untrackedEntries) {
  const hash = crypto.createHash("sha256");
  updateFramed(hash, "workspace-patch-state-v2");
  updateFramed(hash, trackedMetadata);

  for (const entry of [...trackedEntries].sort((left, right) => compareBuffers(left.pathBytes, right.pathBytes))) {
    updateFramed(hash, "tracked-path");
    updateFramed(hash, entry.pathBytes);
    updateFramed(hash, entry.mode);
    updateFramed(hash, entry.bytes);
  }

  for (const entry of [...untrackedEntries].sort((left, right) => compareBuffers(left.pathBytes, right.pathBytes))) {
    updateFramed(hash, "untracked-path");
    updateFramed(hash, entry.pathBytes);
    updateFramed(hash, entry.mode);
    updateFramed(hash, entry.bytes);
  }
  return hash.digest("hex");
}

function collectDiff({ workspaceRoot, baseCommit, paths, policy, enforceReadPolicy = false, includePatchHash = false } = {}) {
  if (!workspaceRoot || typeof baseCommit !== "string" || !baseCommit) throw new TypeError("workspaceRoot and baseCommit are required");
  const filters = normalizeFilters(paths);
  const resolvedBase = resolveBaseCommit(workspaceRoot, baseCommit);
  if (enforceReadPolicy) assertReadableFilters(workspaceRoot, filters, policy);

  const trackedMetadata = runGit(workspaceRoot, [
    "--literal-pathspecs", "diff", "--raw", "--no-renames", "-z", resolvedBase, "--",
  ]);
  const allTrackedPaths = splitNul(runGit(workspaceRoot, [
    "--literal-pathspecs", "diff", "--name-only", "--no-renames", "-z", resolvedBase, "--",
  ])).sort(compareBuffers);
  const selectedTrackedPaths = allTrackedPaths.filter((pathBytes) => {
    const decoded = decodePath(pathBytes);
    const matches = decoded === null ? !filters : matchesFilter(decoded, filters);
    return matches && (!enforceReadPolicy || isReadablePath(workspaceRoot, pathBytes, policy));
  });

  let trackedPatch;
  if (enforceReadPolicy || filters) {
    const patches = [];
    for (const pathBytes of selectedTrackedPaths) {
      const relativePath = decodePath(pathBytes);
      // Non-UTF-8 paths cannot be passed through JavaScript's string argv without loss.
      if (relativePath === null) continue;
      patches.push(runGit(workspaceRoot, [
        "--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", "--binary", "--no-renames", resolvedBase, "--", relativePath,
      ]));
    }
    trackedPatch = Buffer.concat(patches);
  } else {
    trackedPatch = runGit(workspaceRoot, [
      "--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", "--binary", "--no-renames", resolvedBase, "--",
    ]);
  }

  const allUntrackedPaths = splitNul(runGit(workspaceRoot, [
    "--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z",
  ])).sort(compareBuffers);
  const selectedUntrackedPaths = allUntrackedPaths.filter((pathBytes) => {
    const decoded = decodePath(pathBytes);
    const matches = decoded === null ? !filters : matchesFilter(decoded, filters);
    return matches && (!enforceReadPolicy || isReadablePath(workspaceRoot, pathBytes, policy));
  });

  const untrackedFiles = [];
  const untrackedEntries = [];
  const generatedPatches = [];
  for (const relativePathBytes of selectedUntrackedPaths) {
    const entry = readWorkspaceEntry(absolutePathBuffer(workspaceRoot, relativePathBytes));
    untrackedFiles.push(displayPath(relativePathBytes));
    untrackedEntries.push({ pathBytes: relativePathBytes, mode: entry.mode, bytes: entry.bytes });
    generatedPatches.push(untrackedPatch(workspaceRoot, relativePathBytes, entry));
  }

  const changedFiles = [...new Set([
    ...selectedTrackedPaths.map(displayPath),
    ...untrackedFiles,
  ])].sort((left, right) => left.localeCompare(right, "en"));
  const trackedText = trackedPatch.toString("utf8").replace(/\n+$/, "");
  const patchText = [trackedText, ...generatedPatches.map((patch) => patch.replace(/\n+$/, ""))]
    .filter(Boolean).join("\n") + ((trackedText || generatedPatches.length) ? "\n" : "");

  let patchHash;
  if (includePatchHash) {
    const trackedRawEntries = [];
    for (const pathBytes of allTrackedPaths) {
      const absolutePath = absolutePathBuffer(workspaceRoot, pathBytes);
      try {
        const entry = readWorkspaceEntry(absolutePath);
        trackedRawEntries.push({ pathBytes, mode: entry.mode, bytes: entry.bytes });
      } catch (error) {
        if (error && ["ENOENT", "ENOTDIR"].includes(error.code)) {
          trackedRawEntries.push({ pathBytes, mode: "deleted", bytes: Buffer.alloc(0) });
        } else {
          throw error;
        }
      }
    }
    patchHash = hashWorkspaceState(trackedMetadata, trackedRawEntries, untrackedEntries);
  }

  return { patchText, changedFiles, untrackedFiles, patchHash };
}

function lineCounts(patchText) {
  let additions = 0;
  let deletions = 0;
  for (const line of patchText.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function getGitDiff({ workspaceRoot, baseCommit, paths, maxLines = 400, policy } = {}) {
  if (!Number.isInteger(maxLines) || maxLines < 0) throw new TypeError("maxLines must be a non-negative integer");
  const result = collectDiff({ workspaceRoot, baseCommit, paths, policy, enforceReadPolicy: true });
  const lines = result.patchText.length ? result.patchText.replace(/\n$/, "").split("\n") : [];
  return {
    patchText: lines.length > maxLines ? `${lines.slice(0, maxLines).join("\n")}${maxLines ? "\n" : ""}` : result.patchText,
    truncated: lines.length > maxLines,
    totalLines: lines.length,
  };
}

function computeWorkspacePatchState({ workspaceRoot, baseCommit } = {}) {
  const result = collectDiff({ workspaceRoot, baseCommit, includePatchHash: true });
  const counts = lineCounts(result.patchText);
  return {
    baseCommit,
    changedFiles: result.changedFiles,
    untrackedFiles: result.untrackedFiles,
    patchText: result.patchText,
    patchHash: result.patchHash,
    additions: counts.additions,
    deletions: counts.deletions,
    hasChanges: result.changedFiles.length > 0,
  };
}

module.exports = { getGitDiff, computeWorkspacePatchState };
