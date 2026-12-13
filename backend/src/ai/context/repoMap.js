const fs = require("node:fs");
const path = require("node:path");
const { assertPathInWorkspace } = require("../workspace/workspacePolicy");

const SOURCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json", ".py", ".go", ".rs", ".java", ".html", ".css"]);
const SYMBOL_PATTERNS = [
  /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*class\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:module\.exports|exports\.[A-Za-z_$][\w$]*)\s*=/,
  /^\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)\b/,
];

function buildCompactRepoMap({ workspaceRoot, policy, maxChars = 4000 } = {}) {
  if (!workspaceRoot) throw new TypeError("workspaceRoot is required");
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new TypeError("maxChars must be a non-negative integer");
  const files = [];
  const forbidden = policy?.forbiddenSegments instanceof Set
    ? policy.forbiddenSegments
    : new Set([".git", "node_modules", ".env", ".env.local", "key"]);

  function visit(relativeDirectory) {
    let absoluteDirectory;
    try {
      absoluteDirectory = assertPathInWorkspace({
        workspaceRoot,
        relativePath: relativeDirectory || ".",
        mode: "read",
        policy,
      }).absolutePath;
    } catch {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(absoluteDirectory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name, "en"));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (forbidden.has(entry.name) || entry.name.startsWith(".env.")) continue;
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      let target;
      try {
        target = assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy }).absolutePath;
      } catch {
        continue;
      }
      if (entry.isDirectory()) visit(relativePath);
      else if (entry.isFile()) files.push({ relativePath, absolutePath: target });
    }
  }

  visit("");
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"));
  const lines = [];
  for (const file of files) {
    let line = `- ${file.relativePath}`;
    if (SOURCE_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase())) {
      try {
        const content = fs.readFileSync(file.absolutePath, "utf8");
        if (!content.includes("\0")) {
          const symbols = [];
          for (const sourceLine of content.split(/\r?\n/)) {
            for (const pattern of SYMBOL_PATTERNS) {
              const match = sourceLine.match(pattern);
              if (match) {
                const hint = match[1] ? `${pattern === SYMBOL_PATTERNS[2] ? "module.exports" : match[1]}` : "module.exports";
                if (!symbols.includes(hint)) symbols.push(hint);
                break;
              }
            }
            if (symbols.length >= 6) break;
          }
          if (symbols.length) line += ` — ${symbols.join(", ")}`;
        }
      } catch {
        // A filename remains useful even when its contents cannot be read.
      }
    }
    lines.push(line);
  }

  const fullText = lines.join("\n");
  if (fullText.length <= maxChars) return { text: fullText, fileCount: files.length, truncated: false };
  if (maxChars === 0) return { text: "", fileCount: files.length, truncated: true };
  const marker = "… (repository map truncated)";
  if (maxChars <= marker.length) return { text: marker.slice(0, maxChars), fileCount: files.length, truncated: true };
  const prefix = fullText.slice(0, maxChars - marker.length - 1);
  const completeLineEnd = prefix.lastIndexOf("\n");
  if (completeLineEnd < 0) return { text: marker, fileCount: files.length, truncated: true };
  return { text: `${prefix.slice(0, completeLineEnd)}\n${marker}`, fileCount: files.length, truncated: true };
}

module.exports = { buildCompactRepoMap };
