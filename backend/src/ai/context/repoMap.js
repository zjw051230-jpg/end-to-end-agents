const fs = require("node:fs");
const path = require("node:path");
const { assertPathInWorkspace } = require("../workspace/workspacePolicy");

const SOURCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json", ".py", ".go", ".rs", ".java", ".html", ".css"]);
const ROOT_PRIORITY = new Set(["package.json", "README.md", "readme.md"]);

function buildCompactRepoMap({ workspaceRoot, policy, maxChars = 4000 } = {}) {
  if (!workspaceRoot) throw new TypeError("workspaceRoot is required");
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new TypeError("maxChars must be a non-negative integer");
  const files = scanFiles(workspaceRoot, policy);
  const byPath = new Map(files.map((file) => [file.relativePath, file]));
  const references = new Map(files.map((file) => [file.relativePath, 0]));
  for (const file of files) {
    if (!file.content) continue;
    for (const match of file.content.matchAll(/(?:require\s*\(\s*|from\s*)["'](\.[^"']+)["']/g)) {
      const resolved = resolveImport(file.relativePath, match[1], byPath);
      if (resolved) references.set(resolved, references.get(resolved) + 1);
    }
  }
  const ranked = files.map((file) => ({
    ...file,
    referenceRank: references.get(file.relativePath) || 0,
    rootPriority: ROOT_PRIORITY.has(file.relativePath) ? 1 : 0,
    line: renderFileLine(file),
  })).sort((a, b) => b.rootPriority - a.rootPriority || b.referenceRank - a.referenceRank || a.relativePath.localeCompare(b.relativePath, "en"));
  const fullText = ranked.map((item) => item.line).join("\n");
  if (fullText.length <= maxChars) return { text: fullText, fileCount: files.length, truncated: false, rankedFiles: ranked.length };
  const selected = [];
  let used = 0;
  const marker = "… (repository map truncated)";
  for (const item of ranked) {
    const separator = selected.length ? 1 : 0;
    const reserveMarker = selected.length < ranked.length - 1 ? marker.length + 1 : 0;
    if (used + separator + item.line.length + reserveMarker > maxChars) break;
    selected.push(item);
    used += separator + item.line.length;
  }
  const text = selected.map((item) => item.line).join("\n");
  const truncated = selected.length < files.length;
  let output = text;
  if (truncated && maxChars > 0) {
    const suffix = marker.slice(0, maxChars);
    if (output.length + (output ? 1 : 0) + suffix.length <= maxChars) output += `${output ? "\n" : ""}${suffix}`;
    else if (!output) output = suffix;
  }
  return { text: output, fileCount: files.length, truncated, rankedFiles: ranked.length };
}

function scanFiles(workspaceRoot, policy) {
  const files = [];
  const forbidden = policy?.forbiddenSegments instanceof Set ? policy.forbiddenSegments : new Set([".git", "node_modules", ".env", ".env.local", "key"]);
  function visit(directory) {
    let absolute;
    try { absolute = assertPathInWorkspace({ workspaceRoot, relativePath: directory || ".", mode: "read", policy }).absolutePath; } catch { return; }
    let entries;
    try { entries = fs.readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en")); } catch { return; }
    for (const entry of entries) {
      if (forbidden.has(entry.name) || entry.name.startsWith(".env.")) continue;
      const relativePath = directory ? `${directory}/${entry.name}` : entry.name;
      let target;
      try { target = assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy }).absolutePath; } catch { continue; }
      if (entry.isDirectory()) visit(relativePath);
      else if (entry.isFile()) {
        let content = "";
        if (SOURCE_EXTENSIONS.has(path.extname(relativePath).toLowerCase())) {
          try { content = fs.readFileSync(target, "utf8"); if (content.includes("\0")) content = ""; } catch { /* Keep the path hint. */ }
        }
        files.push({ relativePath, absolutePath: target, content });
      }
    }
  }
  visit("");
  return files;
}

function resolveImport(fromPath, specifier, byPath) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier));
  const candidates = [base, ...[".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json"].map((ext) => `${base}${ext}`), ...["index.js", "index.cjs", "index.mjs", "index.ts"].map((name) => `${base}/${name}`)];
  return candidates.find((candidate) => byPath.has(candidate));
}

function renderFileLine(file) {
  let line = `- ${file.relativePath}`;
  if (!file.content) return line;
  const symbols = [];
  const add = (name) => { if (name && !symbols.includes(name) && symbols.length < 8) symbols.push(name); };
  for (const row of file.content.split(/\r?\n/)) {
    let match;
    if ((match = row.match(/^\s*(?:async\s+)?function\s+([\w$]+)/))) add(match[1]);
    if ((match = row.match(/^\s*class\s+([\w$]+)/))) add(match[1]);
    if ((match = row.match(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([\w$]+)/))) add(match[1]);
    if ((match = row.match(/^\s*export\s*\{([^}]+)\}/))) match[1].split(",").forEach((item) => add(item.trim().split(/\s+as\s+/)[0]));
    if ((match = row.match(/module\.exports\s*=\s*\{([^}]+)\}/))) match[1].split(",").forEach((item) => add(item.trim().split(/\s*:\s*/)[0]));
    if ((match = row.match(/(?:router|app)\.(get|post|put|patch|delete)\s*\(\s*["']([^"']+)/i))) add(`${match[1].toUpperCase()} ${match[2]}`);
    if ((match = row.match(/(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[^\s"'`]+)/))) add(`${match[1]} ${match[2]}`);
  }
  if (symbols.length) line += ` — ${symbols.join(", ")}`;
  return line;
}

function loadWorkspaceInstructions({ workspaceRoot, policy, maxChars = 2000 } = {}) {
  if (!workspaceRoot) throw new TypeError("workspaceRoot is required");
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new TypeError("maxChars must be a non-negative integer");
  const maxBytes = Math.min(65536, maxChars * 4 + 1024);
  for (const relativePath of ["AGENTS.md", "CLAUDE.md"]) {
    let descriptor;
    try {
      const checked = assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy });
      descriptor = fs.openSync(checked.absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      if (!fs.fstatSync(descriptor).isFile()) continue;
      const buffer = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(descriptor, buffer, 0, maxBytes, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8").trim();
      if (text) return { path: relativePath, text: text.length > maxChars ? text.slice(0, maxChars).trimEnd() : text, truncated: text.length > maxChars };
    } catch { /* Missing, unreadable, or forbidden instruction files are ignored. */ }
    finally { if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch { /* best effort */ } } }
  }
  return null;
}

module.exports = { buildCompactRepoMap, loadWorkspaceInstructions };
