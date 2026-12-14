function createExploreEvidenceCollector({ maxFiles = 12, maxExcerptChars = 12000, maxTotalChars = 12000 } = {}) {
  for (const [name, value] of Object.entries({ maxFiles, maxExcerptChars, maxTotalChars })) {
    if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`);
  }

  const files = new Map();
  const searchHits = [];
  const searchHitSet = new Set();

  function recordToolResult({ toolName, args, result } = {}) {
    if (toolName === "read_file" && result?.ok === true && typeof result.relativePath === "string" && result.relativePath) {
      const relativePath = result.relativePath;
      let entry = files.get(relativePath);
      const nextHash = result.contentHash ?? null;
      if (entry && result.contentHash !== undefined && entry.contentHash !== result.contentHash) {
        entry.contentHash = result.contentHash;
        entry.totalLines = result.totalLines ?? null;
        entry.ranges = [];
        entry.excerpt = "";
      }
      if (!entry) {
        if (files.size >= maxFiles) return;
        entry = { relativePath, contentHash: nextHash, totalLines: result.totalLines ?? null, ranges: [], excerpt: "" };
        files.set(relativePath, entry);
      }

      if (result.contentHash !== undefined) entry.contentHash = result.contentHash;
      if (result.totalLines !== undefined) entry.totalLines = result.totalLines;
      const newRanges = mergeRanges(entry.ranges, rangesFromResult(args, result));
      const addedRange = newRanges.length !== entry.ranges.length
        || newRanges.some((range, index) => range.startLine !== entry.ranges[index]?.startLine
          || range.endLine !== entry.ranges[index]?.endLine);
      entry.ranges = newRanges;

      if (addedRange) {
        const excerpt = resultExcerpt(result);
        if (excerpt) entry.excerpt = mergeExcerpt(entry.excerpt, excerpt, maxExcerptChars);
      } else if (!entry.excerpt) {
        entry.excerpt = resultExcerpt(result).slice(0, maxExcerptChars);
      }
      return;
    }

    if (toolName === "search_code" && result?.ok === true) {
      const matches = Array.isArray(result.matches) ? result.matches : [];
      for (const match of matches) {
        if (searchHits.length >= 10) break;
        const path = String(match?.path || match?.relativePath || match?.filePath || "").trim();
        const line = Number(match?.line);
        if (!path || !Number.isInteger(line) || line < 1) continue;
        const pointer = `${path}:${line}`;
        if (searchHitSet.has(pointer)) continue;
        searchHitSet.add(pointer);
        searchHits.push(pointer);
      }
    }
  }

  function getSummary() {
    return {
      filesReadCount: files.size,
      searchHitsCount: searchHits.length,
      files: sortedFiles().map(({ relativePath, contentHash, totalLines }) => ({ relativePath, contentHash, totalLines })),
    };
  }

  function buildHandoffDigest({ validateFile, candidateFiles = [], maxFullFileLines = 140 } = {}) {
    const candidates = new Set(candidateFiles.map((item) => typeof item === "string" ? item : item?.path).filter(Boolean));
    const digestFiles = sortedFiles().filter((entry) => !validateFile || validateFile(entry) === true).map((entry) => ({
      relativePath: entry.relativePath,
      contentHash: entry.contentHash,
      totalLines: entry.totalLines,
      excerpt: entry.excerpt.slice(0, maxExcerptChars),
      full: candidates.has(entry.relativePath) && Number(entry.totalLines) <= maxFullFileLines
        && entry.ranges.some((range) => range.startLine <= 1 && range.endLine >= Number(entry.totalLines))
        && entry.excerpt.length < maxExcerptChars,
    }));
    const includedHits = searchHits.slice();
    const digest = { files: digestFiles, searchHits: includedHits };
    let text = JSON.stringify(digest);
    let truncated = false;

    // Keep every file pointer in the digest and spend the remaining budget on excerpts and hits.
    while (text.length > maxTotalChars && includedHits.length) {
      includedHits.pop();
      truncated = true;
      text = JSON.stringify({ files: digestFiles, searchHits: includedHits });
    }
    while (text.length > maxTotalChars) {
      const index = [...digestFiles].reverse().findIndex((file) => file.excerpt.length > 0);
      if (index < 0) break;
      const fileIndex = digestFiles.length - index - 1;
      const excerpt = digestFiles[fileIndex].excerpt;
      digestFiles[fileIndex].full = false;
      const excess = text.length - maxTotalChars;
      digestFiles[fileIndex].excerpt = excerpt.slice(0, Math.max(0, excerpt.length - Math.max(1, excess)));
      truncated = true;
      text = JSON.stringify({ files: digestFiles, searchHits: includedHits });
    }

    if (text.length > maxTotalChars) {
      // Very small caller budgets cannot encode all metadata. Preserve the hard character cap.
      text = maxTotalChars >= 2 ? "{}" : "";
      truncated = true;
      return { text, filesIncluded: 0, truncated, totalChars: text.length };
    }
    return { text, filesIncluded: digestFiles.length, truncated, totalChars: text.length };
  }

  function sortedFiles() {
    return [...files.values()].sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"));
  }

  return { recordToolResult, getSummary, buildHandoffDigest };
}

function rangesFromResult(args = {}, result = {}) {
  const candidates = Array.isArray(result.ranges) && result.ranges.length
    ? result.ranges
    : [{
      startLine: result.startLine ?? args.startLine ?? 1,
      endLine: result.endLine ?? args.endLine ?? result.totalLines ?? args.startLine ?? 1,
    }];
  return candidates.map((range) => ({
    startLine: Number(range?.startLine ?? range?.start ?? range?.line),
    endLine: Number(range?.endLine ?? range?.end ?? range?.line),
  })).filter((range) => Number.isInteger(range.startLine) && range.startLine > 0
    && Number.isInteger(range.endLine) && range.endLine >= range.startLine);
}

function mergeRanges(existing, additions) {
  const sorted = [...existing, ...additions]
    .map(({ startLine, endLine }) => ({ startLine, endLine }))
    .sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
  const merged = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function resultExcerpt(result) {
  for (const key of ["content", "excerpt", "preview", "text"]) {
    if (typeof result?.[key] === "string") return result[key];
  }
  return "";
}

function mergeExcerpt(existing, added, maxChars) {
  if (!existing) return added.slice(0, maxChars);
  if (!added || existing.includes(added)) return existing.slice(0, maxChars);
  if (added.includes(existing)) return added.slice(0, maxChars);

  const existingLines = numberedLines(existing);
  const addedLines = numberedLines(added);
  let merged;
  if (existingLines && addedLines) {
    const byNumber = new Map(existingLines);
    for (const [line, text] of addedLines) byNumber.set(line, text);
    merged = [...byNumber.entries()].sort((left, right) => left[0] - right[0]).map(([, text]) => text).join("\n");
  } else {
    merged = `${existing}\n${added}`;
  }
  return merged.slice(0, maxChars);
}

function numberedLines(value) {
  const lines = value.split("\n");
  const parsed = [];
  for (const line of lines) {
    const match = line.match(/^(\d+):\s?(.*)$/);
    if (!match) return null;
    parsed.push([Number(match[1]), line]);
  }
  return parsed;
}

module.exports = { createExploreEvidenceCollector };
