const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createFile, editFile } = require("./editEngine");
const { getGitDiff } = require("./diffTool");
const { listFiles, readFile, searchCode } = require("./fileTools");
const { createVerificationTool } = require("./verificationTool");

function schema(name, description, properties = {}, required = []) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties, required, additionalProperties: false },
    },
  };
}

const readSchemas = [
  schema("list_files", "List workspace files and directories", {
    relativePath: { type: "string", default: "." }, depth: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 0 }, offset: { type: "integer", minimum: 0 },
  }),
  schema("search_code", "Search workspace source files for a literal string", {
    query: { type: "string", minLength: 1 }, relativePath: { type: "string", default: "." },
    limit: { type: "integer", minimum: 0 }, caseSensitive: { type: "boolean" },
  }, ["query"]),
  schema("read_file", "Read a numbered range of lines from a workspace file", {
    relativePath: { type: "string" }, startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 }, maxLines: { type: "integer", minimum: 0 },
  }, ["relativePath"]),
  schema("git_diff", "Read the workspace patch relative to its base commit", {
    paths: { type: "array", items: { type: "string" } }, maxLines: { type: "integer", minimum: 0 },
  }),
];

const TOOL_SCHEMAS = Object.freeze({
  explore: Object.freeze(readSchemas),
  coding: Object.freeze([
    ...readSchemas,
    schema("edit_file", "Apply unambiguous literal edits to a file with a matching content hash", {
      relativePath: { type: "string" }, expectedHash: { type: "string" },
      edits: { type: "array", minItems: 1, items: { type: "object", properties: {
        target: { type: "string", minLength: 1 }, replacement: { type: "string" },
        startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 },
      }, required: ["target", "replacement"], additionalProperties: false } },
    }, ["relativePath", "expectedHash", "edits"]),
    schema("create_file", "Create a new file inside the writable workspace scope", {
      relativePath: { type: "string" }, content: { type: "string" },
    }, ["relativePath", "content"]),
    schema("run_verification", "Run a host-registered verification profile", {
      profileId: { type: "string" },
    }, ["profileId"]),
    schema("finish", "Mark the coding interaction as finished", {}),
  ]),
});

function createToolRuntime({ workspaceRoot, baseCommit, policy, profiles, logDir, maxOutputChars = 12000, mode = "coding" } = {}) {
  if (!Object.prototype.hasOwnProperty.call(TOOL_SCHEMAS, mode)) throw new TypeError(`Unknown tool mode: ${mode}`);
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < 0) throw new TypeError("maxOutputChars must be a non-negative integer");
  const verification = createVerificationTool({ workspaceRoot, baseCommit, profiles, logDir });
  let workspaceVersion = 0;
  let latestVerificationReceipt = null;
  const allowed = new Set(TOOL_SCHEMAS[mode].map((item) => item.function.name));

  function spillIfNeeded(result) {
    let serialized;
    try { serialized = JSON.stringify(result); } catch { serialized = JSON.stringify({ error: "Tool output could not be serialized" }); }
    if (serialized.length <= maxOutputChars) return result;
    let spilledTo = null;
    if (logDir) {
      fs.mkdirSync(logDir, { recursive: true });
      spilledTo = path.join(logDir, `tool-output-${crypto.randomUUID()}.json`);
      const temporary = `${spilledTo}.tmp-${process.pid}`;
      fs.writeFileSync(temporary, serialized, { mode: 0o600 });
      fs.renameSync(temporary, spilledTo);
    }
    return { outputTruncated: true, preview: serialized.slice(0, maxOutputChars), spilledTo };
  }

  function executeToolCall(name, args = {}) {
    if (!allowed.has(name)) {
      const known = Object.values(TOOL_SCHEMAS).some((items) => items.some((item) => item.function.name === name));
      return { ok: false, errorCode: known ? "TOOL_NOT_ALLOWED" : "UNKNOWN_TOOL", message: known ? `${name} is not allowed in ${mode} mode` : `Unknown tool: ${name}` };
    }
    const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    let result;
    switch (name) {
      case "list_files": result = listFiles({ ...input, workspaceRoot, policy }); break;
      case "search_code": result = searchCode({ ...input, workspaceRoot, policy }); break;
      case "read_file": result = readFile({ ...input, workspaceRoot, policy }); break;
      case "git_diff": result = getGitDiff({ ...input, workspaceRoot, baseCommit }); break;
      case "edit_file": result = editFile({ ...input, workspaceRoot, policy }); break;
      case "create_file": result = createFile({ ...input, workspaceRoot, policy }); break;
      case "run_verification": result = verification(input); break;
      case "finish": result = { ok: true, finished: true, workspaceVersion, latestVerificationReceipt }; break;
      default: result = { ok: false, errorCode: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` };
    }
    if ((name === "edit_file" || name === "create_file") && result && result.ok) workspaceVersion += 1;
    if (name === "run_verification" && result && result.receiptId) latestVerificationReceipt = result;
    return spillIfNeeded(result);
  }

  return {
    mode,
    executeToolCall,
    getWorkspaceVersion: () => workspaceVersion,
    getLatestVerificationReceipt: () => latestVerificationReceipt,
    getToolSchemas: () => TOOL_SCHEMAS[mode],
  };
}

module.exports = { TOOL_SCHEMAS, createToolRuntime };
