const { createExploreEvidenceCollector } = require("./exploreHandoff");
const { compactObservationHistory } = require("./observationBudget");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildCompactRepoMap, loadWorkspaceInstructions } = require("./repoMap");
const { summarizeVerificationFailure } = require("./failureSummary");

describe("ranked repository context and verification localization", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "context-engineering-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("ranks referenced files, extracts exports and routes, and safely bounds workspace instructions", () => {
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "core.js"), "module.exports = { alpha, beta };\nrouter.get('/api/items', handler);\n");
    fs.writeFileSync(path.join(root, "src", "entry.js"), "const core = require('./core');\n");
    fs.writeFileSync(path.join(root, "src", "unused.js"), "function unused() {}\n");
    fs.writeFileSync(path.join(root, "AGENTS.md"), "Keep changes small.\nUse the registered verification profile.");
    const map = buildCompactRepoMap({ workspaceRoot: root, maxChars: 105 });
    expect(map.text).toContain("src/core.js");
    expect(map.text).not.toContain("src/unused.js");
    const full = buildCompactRepoMap({ workspaceRoot: root, maxChars: 1000 }).text;
    expect(full).toContain("alpha, beta");
    expect(full).toContain("GET /api/items");
    expect(loadWorkspaceInstructions({ workspaceRoot: root, maxChars: 17 })).toEqual({ path: "AGENTS.md", text: "Keep changes smal", truncated: true });
  });

  it("rejects a symlinked AGENTS.md and reads only a bounded regular CLAUDE.md fallback", () => {
    const outside = path.join(root, "outside.md");
    fs.writeFileSync(outside, "outside instructions");
    fs.symlinkSync(outside, path.join(root, "AGENTS.md"));
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "C".repeat(100000));
    const result = loadWorkspaceInstructions({ workspaceRoot: root, maxChars: 25 });
    expect(result).toEqual({ path: "CLAUDE.md", text: "C".repeat(25), truncated: true });
  });

  it("extracts failure names, source locations and assertions within the strict JSON budget", () => {
    const result = summarizeVerificationFailure({
      profileId: "full", exitCode: 1, failureReason: "TESTS_FAILED", testsExecuted: 4, testsFailed: 2,
      stdoutTail: "✖ rejects invalid input\nnot ok 2 - handles empty values\nFAIL src/a.test.js > service\n    at run (backend/src/a.js:42:10)\nAssertionError: expected 1 to equal 2\nexpected: 1\nactual: 2",
    }, { maxChars: 2200 });
    expect(result.failingTests).toEqual(expect.arrayContaining(["rejects invalid input", "handles empty values", "src/a.test.js > service"]));
    expect(result.locations).toContain("src/a.js:42");
    expect(result.assertions.join(" ")).toContain("AssertionError");
    const bounded = summarizeVerificationFailure({ profileId: "x", failureReason: "y", stdoutTail: "× " + "bad test ".repeat(400) }, { maxChars: 180 });
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(180);
  });
});

describe("exploration evidence handoff", () => {
  it("replaces all excerpts when a reread observes a new file revision", () => {
    const collector = createExploreEvidenceCollector();
    const read = (hash, content) => collector.recordToolResult({ toolName: "read_file", args: { startLine: 1, endLine: 2 }, result: { ok: true, relativePath: "src/a.js", contentHash: hash, totalLines: 2, startLine: 1, endLine: 2, content } });
    read("old", "1: OLD_SECRET\n2: old");
    read("new", "1: NEW_VERSION\n2: new");
    const digest = collector.buildHandoffDigest();
    expect(digest.text).toContain("NEW_VERSION");
    expect(digest.text).not.toContain("OLD_SECRET");
  });

  it("drops stale or unreadable evidence before constructing the handoff", () => {
    const collector = createExploreEvidenceCollector();
    collector.recordToolResult({ toolName: "read_file", args: {}, result: { ok: true, relativePath: "src/a.js", contentHash: "old", content: "old excerpt" } });
    expect(JSON.parse(collector.buildHandoffDigest({ validateFile: () => false }).text).files).toEqual([]);
  });
  it("hands off complete small candidate files with verified hashes within the budget", () => {
    const collector = createExploreEvidenceCollector();
    const content = Array.from({ length: 3 }, (_, i) => `${i + 1}: const line${i + 1} = true;`).join("\n");
    collector.recordToolResult({ toolName: "read_file", args: { startLine: 1, endLine: 3 }, result: { ok: true, relativePath: "src/a.js", contentHash: "verified", totalLines: 3, startLine: 1, endLine: 3, content } });
    const result = collector.buildHandoffDigest({ candidateFiles: ["src/a.js"], validateFile: () => true });
    expect(result.totalChars).toBeLessThanOrEqual(12000);
    expect(JSON.parse(result.text).files[0]).toMatchObject({ contentHash: "verified", excerpt: content, full: true });
  });
  it("deduplicates file reads, preserves hashes, captures search pointers, and caps the digest", () => {
    const collector = createExploreEvidenceCollector({ maxFiles: 4, maxExcerptChars: 120, maxTotalChars: 240 });
    collector.recordToolResult({
      toolName: "read_file",
      args: { relativePath: "src/service.js", startLine: 1, endLine: 2 },
      result: {
        ok: true,
        relativePath: "src/service.js",
        contentHash: "hash-current",
        totalLines: 4,
        startLine: 1,
        endLine: 2,
        content: "1: first line\n2: second line",
      },
    });
    collector.recordToolResult({
      toolName: "read_file",
      args: { relativePath: "src/service.js", startLine: 1, endLine: 2 },
      result: {
        ok: true,
        relativePath: "src/service.js",
        contentHash: "hash-current",
        totalLines: 4,
        startLine: 1,
        endLine: 2,
        content: "1: first line\n2: second line",
      },
    });
    collector.recordToolResult({
      toolName: "read_file",
      args: { relativePath: "src/service.js", startLine: 3, endLine: 4 },
      result: {
        ok: true,
        relativePath: "src/service.js",
        totalLines: 4,
        startLine: 3,
        endLine: 4,
        content: "3: third line\n4: fourth line",
      },
    });
    collector.recordToolResult({
      toolName: "search_code",
      args: { query: "service" },
      result: {
        ok: true,
        matches: Array.from({ length: 12 }, (_, index) => ({ path: `src/file-${index}.js`, line: index + 1 })),
      },
    });

    expect(collector.getSummary()).toEqual({
      filesReadCount: 1,
      searchHitsCount: 10,
      files: [{ relativePath: "src/service.js", contentHash: "hash-current", totalLines: 4 }],
    });
    const handoff = collector.buildHandoffDigest();
    expect(handoff.totalChars).toBeLessThanOrEqual(240);
    expect(handoff.totalChars).toBe(handoff.text.length);
    expect(handoff.truncated).toBe(true);
    const digest = JSON.parse(handoff.text);
    expect(digest.files).toHaveLength(1);
    expect(digest.files[0]).toMatchObject({
      relativePath: "src/service.js",
      contentHash: "hash-current",
      totalLines: 4,
    });
    expect(digest.files[0].excerpt).toContain("1: first line");
    expect(digest.files[0].excerpt).toContain("4: fourth line");
    expect(digest.searchHits.length).toBeLessThanOrEqual(10);
    expect(new Set(digest.searchHits).size).toBe(digest.searchHits.length);
  });
});

describe("structured observation compaction", () => {
  it("keeps tool-call pairs ordered, retains hash metadata, and reports immutable savings", () => {
    const oldResult = JSON.stringify({
      ok: true,
      relativePath: "src/old.js",
      contentHash: "old-content-hash",
      newHash: "new-content-hash",
      content: "old observation ".repeat(100),
    });
    const recentResult = JSON.stringify({ ok: true, relativePath: "src/recent.js", content: "recent result" });
    const messages = [
      { role: "assistant", tool_calls: [{ id: "old-call", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", name: "read_file", tool_call_id: "old-call", content: oldResult },
      { role: "assistant", tool_calls: [{ id: "recent-call", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", name: "read_file", tool_call_id: "recent-call", content: recentResult },
    ];
    const before = structuredClone(messages);

    const result = compactObservationHistory(messages, {
      keepRecentTurns: 1,
      maxAgedChars: 80,
      maxTotalHistoryChars: 100000,
    });

    expect(messages).toEqual(before);
    expect(result.messages.map((message) => message.tool_call_id).filter(Boolean)).toEqual(["old-call", "recent-call"]);
    expect(result.messages[0].tool_calls[0].id).toBe("old-call");
    expect(result.messages[2].tool_calls[0].id).toBe("recent-call");
    expect(result.messages[3]).toEqual(messages[3]);
    expect(result.compactedCount).toBe(1);
    expect(result.savedChars).toBe(oldResult.length - result.messages[1].content.length);
    expect(result.savedChars).toBeGreaterThan(0);
    expect(JSON.parse(result.messages[1].content)).toMatchObject({
      compacted: true,
      tool: "read_file",
      relativePath: "src/old.js",
      contentHash: "old-content-hash",
      newHash: "new-content-hash",
      ok: true,
      originalChars: oldResult.length,
      preview: expect.any(String),
    });
  });

  it("compacts oversized recent tool batches while retaining every ordered tool pair", () => {
    const messages = [
      { role: "assistant", tool_calls: [{ id: "a", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: "A".repeat(400) },
      { role: "assistant", tool_calls: [{ id: "b", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "b", content: "B".repeat(400) },
    ];
    const result = compactObservationHistory(messages, { keepRecentTurns: 2, maxAgedChars: 40, maxTotalHistoryChars: 230 });
    expect(result.totalChars).toBeLessThanOrEqual(230);
    expect(result.overBudget).toBe(false);
    expect(result.messages.filter((message) => message.role === "assistant" && message.tool_calls).map((message) => message.tool_calls[0].id)).toEqual(["a", "b"]);
    expect(result.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id)).toEqual(["a", "b"]);
    expect(result.messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant", "tool"]);
  });

  it("reports irreducible history over budget without dropping tool-call pairs", () => {
    const messages = [
      { role: "assistant", tool_calls: [{ id: "large-call", function: { name: "read_file", arguments: "x".repeat(300) } }] },
      { role: "tool", tool_call_id: "large-call", content: "small" },
    ];
    const result = compactObservationHistory(messages, { maxTotalHistoryChars: 20 });
    expect(result.overBudget).toBe(true);
    expect(result.totalChars).toBeGreaterThan(result.maxTotalHistoryChars);
    expect(result.messages[0].tool_calls[0].id).toBe("large-call");
    expect(result.messages[1].tool_call_id).toBe("large-call");
  });
});
