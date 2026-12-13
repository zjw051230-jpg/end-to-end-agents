const { createExploreEvidenceCollector } = require("./exploreHandoff");
const { compactObservationHistory } = require("./observationBudget");

describe("exploration evidence handoff", () => {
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
});
