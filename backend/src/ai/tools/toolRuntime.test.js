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
    expect(editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: computeContentHash(original), edits: [{ target: "missing", replacement: "x" }], policy })).toMatchObject({ ok: false, errorCode: "NO_MATCH", editIndex: 0, currentHash: computeContentHash(original), closestMatch: { startLine: expect.any(Number), endLine: expect.any(Number), excerpt: expect.stringContaining("1:") } });
    const ambiguous = editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: computeContentHash(original), edits: [{ target: "a", replacement: "x" }], policy });
    expect(ambiguous).toMatchObject({ ok: false, errorCode: "AMBIGUOUS_MATCH", matchCount: 4, matchLines: [1, 1, 2, 3] });
    expect(editFile({ workspaceRoot, relativePath: "src/sample.txt", expectedHash: "stale", edits: [{ target: "alpha", replacement: "x" }], policy })).toMatchObject({ ok: false, errorCode: "STALE_FILE", currentHash: computeContentHash(original), currentExcerpt: expect.stringContaining("1: alpha") });
  });

  test("edit_file syntax guards JavaScript and JSON without blocking ESM", () => {
    const jsPath = path.join(workspaceRoot, "src/syntax.js");
    const jsOriginal = "function answer() { return 1; }\n";
    fs.writeFileSync(jsPath, jsOriginal);
    const badJs = editFile({ workspaceRoot, relativePath: "src/syntax.js", expectedHash: computeContentHash(jsOriginal), edits: [{ target: "return 1", replacement: "return (" }], policy });
    expect(badJs).toMatchObject({ ok: false, errorCode: "SYNTAX_ERROR", currentHash: computeContentHash(jsOriginal) });
    expect(fs.readFileSync(jsPath, "utf8")).toBe(jsOriginal);

    const jsonPath = path.join(workspaceRoot, "src/data.json");
    const jsonOriginal = '{"ok": true}\n';
    fs.writeFileSync(jsonPath, jsonOriginal);
    const badJson = editFile({ workspaceRoot, relativePath: "src/data.json", expectedHash: computeContentHash(jsonOriginal), edits: [{ target: "true", replacement: "yes" }], policy });
    expect(badJson).toMatchObject({ ok: false, errorCode: "SYNTAX_ERROR", currentHash: computeContentHash(jsonOriginal) });
    expect(fs.readFileSync(jsonPath, "utf8")).toBe(jsonOriginal);

    const esmOriginal = "export function answer() { return 1; }\n";
    fs.writeFileSync(jsPath, esmOriginal);
    expect(editFile({ workspaceRoot, relativePath: "src/syntax.js", expectedHash: computeContentHash(esmOriginal), edits: [{ target: "return 1", replacement: "return 2" }], policy }).ok).toBe(true);
  });

  test("parses ESM and CommonJS without executing code and validates newly created source", () => {
    const esm = "await Promise.resolve(); export const url = import.meta.url;\n";
    expect(createFile({ workspaceRoot, relativePath: "src/valid.mjs", content: esm, policy })).toMatchObject({ ok: true });
    fs.writeFileSync(path.join(workspaceRoot, "package.json"), '{"type":"module"}');
    expect(createFile({ workspaceRoot, relativePath: "src/valid.js", content: "await Promise.resolve(); export {};\n", policy }).ok).toBe(true);
    expect(createFile({ workspaceRoot, relativePath: "src/bad.mjs", content: "export const = ;", policy })).toMatchObject({ ok: false, errorCode: "SYNTAX_ERROR" });
    expect(createFile({ workspaceRoot, relativePath: "src/bad.cjs", content: "export const x = 1;", policy })).toMatchObject({ ok: false, errorCode: "SYNTAX_ERROR" });
    expect(createFile({ workspaceRoot, relativePath: "src/bad.json", content: "{", policy })).toMatchObject({ ok: false, errorCode: "SYNTAX_ERROR" });
    expect(createFile({ workspaceRoot, relativePath: "src/no-execution.mjs", content: "globalThis.__parseGuardExecuted = true;", policy }).ok).toBe(true);
    expect(globalThis.__parseGuardExecuted).toBeUndefined();
    delete globalThis.__parseGuardExecuted;
  });

  test("bounds no-match recovery and keeps the matched line visible ahead of long context", () => {
    const rows = Array.from({ length: 12000 }, (_, index) => `line-${index + 1}`);
    rows[4999] = "P".repeat(2400);
    rows[5000] = "THE_MATCHED_CENTER_LINE";
    const content = rows.join("\n");
    fs.writeFileSync(path.join(workspaceRoot, "src/large.txt"), content);
    const result = editFile({ workspaceRoot, relativePath: "src/large.txt", expectedHash: computeContentHash(content), edits: [
      { target: "not-present-token", replacement: "x", startLine: 5001, endLine: 5001 },
    ], policy });
    expect(result.errorCode).toBe("NO_MATCH");
    expect(result.closestMatch.startLine).toBe(5001);
    expect(result.closestMatch.excerpt).toContain("5001: THE_MATCHED_CENTER_LINE");
    expect(result.closestMatch.excerpt.length).toBeLessThanOrEqual(1400);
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

  test("resolves batch edits against the original snapshot", () => {
    const filePath = path.join(workspaceRoot, "src/snapshot.txt");
    const original = "first\nsecond\nthird\n";
    fs.writeFileSync(filePath, original);
    const result = editFile({
      workspaceRoot,
      relativePath: "src/snapshot.txt",
      expectedHash: computeContentHash(original),
      edits: [
        { target: "first", replacement: "first\ninserted" },
        { target: "third", replacement: "last", startLine: 3, endLine: 3 },
      ],
      policy,
    });
    expect(result).toMatchObject({ ok: true, appliedEdits: 2 });
    expect(fs.readFileSync(filePath, "utf8")).toBe("first\ninserted\nsecond\nlast\n");

    const overlap = editFile({
      workspaceRoot,
      relativePath: "src/snapshot.txt",
      expectedHash: computeContentHash("first\ninserted\nsecond\nlast\n"),
      edits: [
        { target: "inserted", replacement: "x" },
        { target: "ted\nsecond", replacement: "y" },
      ],
      policy,
    });
    expect(overlap).toMatchObject({ ok: false, errorCode: "OVERLAPPING_EDITS" });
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

  test("filters protected paths from model-visible diffs", () => {
    const privateDirectory = path.join(workspaceRoot, "private");
    fs.mkdirSync(privateDirectory);
    fs.writeFileSync(path.join(privateDirectory, "tracked.txt"), "baseline private content\n");
    git(workspaceRoot, ["add", "--", "private/tracked.txt"]);
    git(workspaceRoot, ["commit", "-qm", "add private fixture"]);
    baseCommit = git(workspaceRoot, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(privateDirectory, "tracked.txt"), "changed private content\n");
    fs.writeFileSync(path.join(privateDirectory, "untracked.txt"), "new private content\n");
    fs.writeFileSync(path.join(workspaceRoot, "src", "visible.txt"), "visible content\n");
    const scopedPolicy = createWorkspacePolicy({
      workspaceRoot,
      writablePrefixes: ["src"],
      forbiddenSegments: [".git", "node_modules", ".env", ".env.local", "key", "private"],
    });
    const runtime = createToolRuntime({ workspaceRoot, baseCommit, policy: scopedPolicy });
    const diff = runtime.executeToolCall("git_diff", {});
    expect(diff.patchText).toContain("visible content");
    expect(diff.patchText).not.toContain("private content");
    expect(runtime.executeToolCall("git_diff", { paths: ["private"] })).toMatchObject({ ok: false, errorCode: "SCOPE_DENIED" });
    expect(runtime.executeToolCall("git_diff", { paths: [".env"] })).toMatchObject({ ok: false, errorCode: "SCOPE_DENIED" });

    const internalState = computeWorkspacePatchState({ workspaceRoot, baseCommit });
    expect(internalState.changedFiles).toEqual(expect.arrayContaining(["private/tracked.txt", "private/untracked.txt", "src/visible.txt"]));
  });

  test("preserves untracked bytes and special filenames", () => {
    const specialPath = path.join(workspaceRoot, "src", 'space name [quote].txt');
    const binaryPath = path.join(workspaceRoot, "src", "raw.bin");
    fs.writeFileSync(specialPath, "plain text\n");
    fs.writeFileSync(binaryPath, Buffer.from([0x00, 0xff, 0x81]));
    const patch = getGitDiff({ workspaceRoot, baseCommit });
    expect(patch.patchText).toContain('diff --git "a/src/space\\040name\\040[quote].txt" "b/src/space\\040name\\040[quote].txt"');
    expect(patch.patchText).toContain("Binary files /dev/null and b/src/raw.bin differ");

    const beforeByteChange = computeWorkspacePatchState({ workspaceRoot, baseCommit }).patchHash;
    fs.writeFileSync(binaryPath, Buffer.from([0x00, 0xfe, 0x81]));
    expect(computeWorkspacePatchState({ workspaceRoot, baseCommit }).patchHash).not.toBe(beforeByteChange);
  });

  test("rejects option-like diff revisions", () => {
    expect(() => getGitDiff({ workspaceRoot, baseCommit: "--output=unexpected.txt" }))
      .toThrow(expect.objectContaining({ code: "INVALID_BASE_COMMIT" }));
    expect(fs.existsSync(path.join(workspaceRoot, "unexpected.txt"))).toBe(false);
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

  test("preserves tool outcomes when spilling fails", () => {
    const blockedLogPath = path.join(tempRoot, "not-a-directory");
    fs.writeFileSync(blockedLogPath, "blocked\n");
    const runtime = createToolRuntime({
      workspaceRoot,
      baseCommit,
      policy,
      maxOutputChars: 1,
      logDir: blockedLogPath,
    });
    const content = "created despite spill failure\n";
    const result = runtime.executeToolCall("create_file", { relativePath: "src/spill-result.txt", content });
    expect(result).toMatchObject({
      ok: true,
      newHash: computeContentHash(content),
      outputTruncated: true,
      spilledTo: null,
      spillError: expect.any(String),
    });
    expect(result.preview).toHaveLength(1);
    expect(runtime.getWorkspaceVersion()).toBe(1);
    expect(fs.readFileSync(path.join(workspaceRoot, "src/spill-result.txt"), "utf8")).toBe(content);
  });
});
