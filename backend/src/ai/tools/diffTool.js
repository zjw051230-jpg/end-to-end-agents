const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function runGit(workspaceRoot, args, encoding = "utf8") {
  const result = spawnSync("git", args, {
    cwd: workspaceRoot,
    shell: false,
    encoding,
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
    const error = new Error((result.stderr || "git command failed").trim());
    error.code = "GIT_COMMAND_FAILED";
    throw error;
  }
  return result.stdout;
}

function normalizeFilters(paths) {
  if (paths === undefined || paths === null) return null;
  if (!Array.isArray(paths) || paths.some((item) => typeof item !== "string" || item.length === 0 || path.isAbsolute(item) || item.split(/[\\/]/).includes(".."))) {
    throw new TypeError("paths must be an array of safe relative paths");
  }
  return [...new Set(paths.map((item) => item.replace(/\\/g, "/")))].sort();
}

function matchesFilter(filePath, filters) {
  if (!filters) return true;
  return filters.some((filter) => filePath === filter || filePath.startsWith(`${filter.replace(/\/$/, "")}/`));
}

function untrackedPatch(workspaceRoot, relativePath) {
  const absolutePath = path.join(workspaceRoot, ...relativePath.split("/"));
  const stats = fs.lstatSync(absolutePath);
  const isSymlink = stats.isSymbolicLink();
  if (!stats.isFile() && !isSymlink) return "";
  const buffer = isSymlink ? Buffer.from(fs.readlinkSync(absolutePath)) : fs.readFileSync(absolutePath);
  const header = `diff --git a/${relativePath} b/${relativePath}\nnew file mode ${isSymlink ? "120000" : stats.mode & 0o111 ? "100755" : "100644"}\n`;
  if (buffer.includes(0)) {
    const contentHash = crypto.createHash("sha256").update(buffer).digest("hex");
    return `${header}index 0000000..${contentHash}\n--- /dev/null\n+++ b/${relativePath}\nBinary files /dev/null and b/${relativePath} differ (${contentHash})\n`;
  }
  const content = buffer.toString("utf8");
  const endsWithNewline = content.endsWith("\n");
  const lines = content.length === 0 ? [] : content.split("\n");
  if (endsWithNewline) lines.pop();
  const addedLineCount = lines.length;
  let patch = `${header}--- /dev/null\n+++ b/${relativePath}\n@@ -0,0 +1,${addedLineCount} @@\n`;
  for (let index = 0; index < lines.length; index += 1) {
    patch += `+${lines[index]}\n`;
    if (index === lines.length - 1 && !endsWithNewline) patch += "\\ No newline at end of file\n";
  }
  return patch;
}

function collectDiff({ workspaceRoot, baseCommit, paths }) {
  if (!workspaceRoot || typeof baseCommit !== "string" || !baseCommit) throw new TypeError("workspaceRoot and baseCommit are required");
  const filters = normalizeFilters(paths);
  const gitArgs = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", "--binary", "--no-renames", baseCommit, "--"];
  if (filters) gitArgs.push(...filters);
  const trackedPatch = runGit(workspaceRoot, gitArgs);

  const untrackedArgs = ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z"];
  if (filters) untrackedArgs.push("--", ...filters);
  const untrackedPaths = runGit(workspaceRoot, untrackedArgs).split("\0").filter(Boolean)
    .filter((relativePath) => matchesFilter(relativePath, filters)).sort();
  const untrackedFiles = [];
  const generatedPatches = [];
  for (const relativePath of untrackedPaths) {
    try {
      const patch = untrackedPatch(workspaceRoot, relativePath);
      if (patch) {
        untrackedFiles.push(relativePath);
        generatedPatches.push(patch);
      }
    } catch {
      // A file that disappears or becomes unreadable during collection is omitted.
    }
  }

  const changedOutput = runGit(workspaceRoot, [
    "--literal-pathspecs", "diff", "--name-only", "--no-renames", "-z", baseCommit, "--", ...(filters || []),
  ]);
  const trackedFiles = changedOutput.split("\0").filter(Boolean);
  const patchText = [trackedPatch.replace(/\n+$/, ""), ...generatedPatches.map((patch) => patch.replace(/\n+$/, ""))]
    .filter(Boolean).join("\n") + ((trackedPatch.trimEnd() || generatedPatches.length) ? "\n" : "");
  const changedFiles = [...new Set([...trackedFiles, ...untrackedFiles])].sort();
  return { patchText, changedFiles, untrackedFiles };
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

function getGitDiff({ workspaceRoot, baseCommit, paths, maxLines = 400 } = {}) {
  if (!Number.isInteger(maxLines) || maxLines < 0) throw new TypeError("maxLines must be a non-negative integer");
  const result = collectDiff({ workspaceRoot, baseCommit, paths });
  const lines = result.patchText.length ? result.patchText.replace(/\n$/, "").split("\n") : [];
  return {
    patchText: lines.length > maxLines ? `${lines.slice(0, maxLines).join("\n")}${maxLines ? "\n" : ""}` : result.patchText,
    truncated: lines.length > maxLines,
    totalLines: lines.length,
  };
}

function computeWorkspacePatchState({ workspaceRoot, baseCommit } = {}) {
  const result = collectDiff({ workspaceRoot, baseCommit });
  const counts = lineCounts(result.patchText);
  return {
    baseCommit,
    changedFiles: result.changedFiles,
    untrackedFiles: result.untrackedFiles,
    patchText: result.patchText,
    patchHash: crypto.createHash("sha256").update(result.patchText).digest("hex"),
    additions: counts.additions,
    deletions: counts.deletions,
    hasChanges: result.changedFiles.length > 0,
  };
}

module.exports = { getGitDiff, computeWorkspacePatchState };
