const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createWorkspacePolicy } = require("../workspace/workspacePolicy");
const { computeContentHash, editFile, createFile } = require("./editEngine");
const { listFiles, searchCode, readFile } = require("./fileTools");
const { computeWorkspacePatchState, getGitDiff } = require("./diffTool");
const { createToolRuntime } = require("./toolRegistry");

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("typed file tools and tool runtime", () => {
  let tempRoot;
  let workspaceRoot;
  let outsideRoot;
  let baseCommit;
  let policy;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "typed-tool-runtime-"));
    workspaceRoot = path.join(tempRoot, "workspace");
    outsideRoot = path.join(tempRoot, "outside");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, "src", "sample.txt"), "alpha\nbeta\nneedle [literal]\n");
    git(workspaceRoot, ["init", "-q"]);
    git(workspaceRoot, ["config", "user.name", "Tool Test"]);
    git(workspaceRoot, ["config", "user.email", "tool-test@example.test"]);
    git(workspaceRoot, ["add", "--", "src/sample.txt"]);
    git(workspaceRoot, ["commit", "-qm", "seed"]);
    baseCommit = git(workspaceRoot, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(outsideRoot, "secret.txt"), "outside\n");
    fs.symlinkSync(outsideRoot, path.join(workspaceRoot, "linked-outside"), "dir");
    policy = createWorkspacePolicy({ workspaceRoot, writablePrefixes: ["src"] });
  });

  afterEach(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  test("edit_file changes one exact match and returns content hashes", () => {
    const filePath = path.join(workspaceRoot, "src/sample.txt");
    const original = fs.readFileSync(filePath, "utf8");
    const result = editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: computeContentHash(original), edits: [{ target: "beta", replacement: "gamma" }], policy });
    expect(result).toMatchObject({ ok: true, appliedEdits: 1, previousHash: computeContentHash(original), newHash: computeContentHash("alpha\ngamma\nneedle [literal]\n") });
    expect(fs.readFileSync(filePath, "utf8")).toContain("gamma");
  });

  test("edit_file rejects no matches, ambiguous matches, and stale hashes", () => {
    const original = fs.readFileSync(path.join(workspaceRoot, "src/sample.txt"), "utf8");
    expect(editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: computeContentHash(original), edits: [{ target: "missing", replacement: "x" }], policy })).toMatchObject({ ok: false, errorCode: "NO_MATCH", editIndex: 0 });
    const ambiguous = editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: computeContentHash(original), edits: [{ target: "a", replacement: "x" }], policy });
    expect(ambiguous).toMatchObject({ ok: false, errorCode: "AMBIGUOUS_MATCH", matchCount: 4, matchLines: [1, 1, 2, 3] });
    expect(editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: "stale", edits: [{ target: "alpha", replacement: "x" }], policy })).toMatchObject({ ok: false, errorCode: "STALE_FILE", currentHash: computeContentHash(original) });
  });

  test("replacement tokens stay literal and a failed edit batch makes no partial write", () => {
    fs.writeFileSync(path.join(workspaceRoot, "src/literal.txt"), "replace\nsecond\n");
    const literalPath = path.join(workspaceRoot, "src/literal.txt");
    const result = editFile({ workspaceRoot, relativePath: "src/literal.txt", expectedHash: computeContentHash("replace\nsecond\n"), edits: [{ target: "replace", replacement: "$&/$1/$$/$`/$'" }], policy });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(literalPath, "utf8")).toBe("$&/$1/$$/$`/$'\nsecond\n");

    const batchOriginal = "first\nsecond\n";
    fs.writeFileSync(path.join(workspaceRoot, "src/batch.txt"), batchOriginal);
    const batchResult = editFile({ workspaceRoot, relativePath: "src/batch.txt", expectedHash: computeContentHash(batchOriginal), edits: [
      { target: "first", replacement: "changed" }, { target: "not present", replacement: "failed" },
    ], policy });
    expect(batchResult).toMatchObject({ ok: false, errorCode: "NO_MATCH", editIndex: 1 });
    expect(fs.readFileSync(path.join(workspaceRoot, "src/batch.txt"), "utf8")).toBe(batchOriginal);
  });

  test("create_file creates within scope and refuses to overwrite", () => {
    expect(createFile({ workspaceRoot, relativePath: "src/new/deep.txt", content: "new file\n", policy })).toMatchObject({ ok: true, relativePath: "src/new/deep.txt", lineCount: 1 });
    expect(fs.readFileSync(path.join(workspaceRoot, "src/new/deep.txt"), "utf8")).toBe("new file\n");
    expect(createFile({ workspaceRoot, relativePath: "src/new/deep.txt", content: "overwrite", policy })).toMatchObject({ ok: false, errorCode: "FILE_EXISTS" });
  });

  test("write paths reject traversal, forbidden segments, unwritable prefixes, and external symlinks", () => {
    for (const relativePath of ["../escape", ".git/config", ".env", "README.md", "linked-outside/secret.txt"]) {
      expect(editFile({ workspaceRoot, relativePath, expectedHash: "", edits: [{ target: "a", replacement: "b" }], policy })).toMatchObject({ ok: false, errorCode: "SCOPE_DENIED" });
      expect(createFile({ workspaceRoot, relativePath, content: "x", policy })).toMatchObject({ ok: false, errorCode: "SCOPE_DENIED" });
    }
    expect(fs.readFileSync(path.join(outsideRoot, "secret.txt"), "utf8")).toBe("outside\n");
  });

  test("list_files paginates, search_code treats the query literally, and read_file numbers lines", () => {
    fs.writeFileSync(path.join(workspaceRoot, "src", "second.txt"), "no match\nneedle [literal]\n");
    fs.writeFileSync(path.join(workspaceRoot, "src", "binary.dat"), Buffer.from([0, 1, 2]));
    const firstPage = listFiles({ workspaceRoot, relativePath: "src", depth: 1, limit: 1, offset: 0, policy });
    expect(firstPage).toMatchObject({ ok: true, total: 3, offset: 0, limit: 1, truncated: true });
    const secondPage = listFiles({ workspaceRoot, relativePath: "src", depth: 1, limit: 2, offset: 1, policy });
    expect(secondPage.entries).toHaveLength(2);
    const search = searchCode({ workspaceRoot, relativePath: "src", query: "[literal]", caseSensitive: true, policy });
    expect(search).toMatchObject({ ok: true, totalMatches: 2, truncated: false });
    expect(search.matches.map((match) => [match.path, match.line])).toEqual([["src/sample.txt", 3], ["src/second.txt", 2]]);
    const read = readFile({ workspaceRoot, relativePath: "src/sample.txt", startLine: 2, endLine: 3, maxLines: 2, policy });
    expect(read).toMatchObject({ ok: true, contentHash: computeContentHash("alpha\nbeta\nneedle [literal]\n"), totalLines: 3, startLine: 2, endLine: 3, truncated: false });
    expect(read.content).toBe("2: beta\n3: needle [literal]");
  });

  test("git_diff reports tracked and untracked changes without changing the index", () => {
    const indexPath = path.join(workspaceRoot, ".git", "index");
    const indexBefore = crypto.createHash("sha256").update(fs.readFileSync(indexPath)).digest("hex");
    fs.writeFileSync(path.join(workspaceRoot, "src/sample.txt"), "tracked edit\n");
    fs.writeFileSync(path.join(workspaceRoot, "src/new-file.txt"), "brand new\nline two\n");
    const diff = getGitDiff({ workspaceRoot, baseCommit, maxLines: 400 });
    expect(diff.patchText).toContain("tracked edit");
    expect(diff.patchText).toContain("new file mode 100644");
    expect(diff.patchText).toContain("+brand new");
    const state = computeWorkspacePatchState({ workspaceRoot, baseCommit });
    expect(state).toMatchObject({ hasChanges: true, changedFiles: ["linked-outside", "src/new-file.txt", "src/sample.txt"], untrackedFiles: ["linked-outside", "src/new-file.txt"] });
    expect(state.patchHash).toHaveLength(64);
    const indexAfter = crypto.createHash("sha256").update(fs.readFileSync(indexPath)).digest("hex");
    expect(indexAfter).toBe(indexBefore);
  });

  test("tool modes enforce capabilities, mutation versions, and output spilling", () => {
    const explore = createToolRuntime({ workspaceRoot, baseCommit, policy, mode: "explore" });
    expect(explore.executeToolCall("edit_file", {})).toMatchObject({ ok: false, errorCode: "TOOL_NOT_ALLOWED" });
    expect(explore.executeToolCall("create_file", {})).toMatchObject({ ok: false, errorCode: "TOOL_NOT_ALLOWED" });
    expect(explore.executeToolCall("run_verification", {})).toMatchObject({ ok: false, errorCode: "TOOL_NOT_ALLOWED" });

    const logDir = path.join(tempRoot, "logs");
    const coding = createToolRuntime({ workspaceRoot, baseCommit, policy, mode: "coding", maxOutputChars: 24, logDir });
    const created = coding.executeToolCall("create_file", { relativePath: "src/runtime.txt", content: "a deliberately oversized tool response" });
    expect(created).toMatchObject({ outputTruncated: true });
    expect(created.preview.length).toBe(24);
    expect(fs.existsSync(created.spilledTo)).toBe(true);
    expect(coding.getWorkspaceVersion()).toBe(1);
    const file = fs.readFileSync(path.join(workspaceRoot, "src/sample.txt"), "utf8");
    const changed = coding.executeToolCall("edit_file", { relativePath: "src/sample.txt", expectedHash: computeContentHash(file), edits: [{ target: "alpha", replacement: "omega" }] });
    expect(changed.outputTruncated).toBe(true);
    expect(coding.getWorkspaceVersion()).toBe(2);
    expect(coding.getToolSchemas().every((tool) => tool.type === "function")).toBe(true);
  });
});
