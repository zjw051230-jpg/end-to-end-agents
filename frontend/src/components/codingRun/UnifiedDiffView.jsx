import React, { useEffect, useMemo, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "./StudioIcons";

function decodeGitDiffPath(raw) {
  const value = String(raw || "");
  if (!(value.startsWith('"') && value.endsWith('"'))) return value;
  const source = value.slice(1, -1);
  const bytes = [];
  let text = "";
  const flushText = () => {
    if (!text) return;
    bytes.push(...new TextEncoder().encode(text));
    text = "";
  };
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "\\") { text += source[index]; continue; }
    const octal = source.slice(index + 1).match(/^[0-7]{1,3}/);
    if (octal) {
      flushText();
      bytes.push(parseInt(octal[0], 8) & 0xff);
      index += octal[0].length;
      continue;
    }
    const escaped = source[index + 1];
    const escapes = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "\\": "\\", '"': '"' };
    text += escapes[escaped] ?? escaped ?? "";
    index += 1;
  }
  flushText();
  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

function diffHeaderPaths(line) {
  const source = line.replace(/^diff --git\s+/, "");
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    while (/\s/.test(source[index] || "")) index += 1;
    if (index >= source.length) break;
    const start = index;
    if (source[index] === '"') {
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index++] === '"') break;
      }
    } else while (index < source.length && !/\s/.test(source[index])) index += 1;
    tokens.push(source.slice(start, index));
  }
  if (tokens.length < 2) return null;
  return [decodeGitDiffPath(tokens[0]), decodeGitDiffPath(tokens[1])];
}

function parsePatchSections(patchText) {
  const sections = [];
  let current = null;
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  String(patchText || "").split("\n").forEach((line) => {
    const header = line.startsWith("diff --git ") ? diffHeaderPaths(line) : null;
    if (header) {
      current = { path: header[1].replace(/^b\//, ""), lines: [] };
      sections.push(current);
      inHunk = false;
      return;
    }
    if (!current && line) {
      current = { path: "Patch", lines: [] };
      sections.push(current);
    }
    if (current) {
      current.lines.push(line);
      if (line.startsWith("@@")) {
        const hunk = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
        oldRemaining = hunk ? Number(hunk[2] ?? 1) : 0;
        newRemaining = hunk ? Number(hunk[4] ?? 1) : 0;
        inHunk = true;
      } else if (!inHunk && (/^---\s/.test(line) || /^\+\+\+\s/.test(line))) {
        // File headers are metadata only outside a hunk.
      } else if (inHunk) {
        const marker = line[0];
        if (marker === " ") { oldRemaining -= 1; newRemaining -= 1; }
        else if (marker === "-") oldRemaining -= 1;
        else if (marker === "+") newRemaining -= 1;
        // A new hunk begins at its header. Counts are retained for accurate
        // line classification and malformed trailing text cannot start a hunk.
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
      } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        inHunk = false;
      }
    }
  });

  return sections.map((section) => {
    let inHunk = false, oldRemaining = 0, newRemaining = 0, oldLine = 1, newLine = 1;
    const typedLines = section.lines.map((line) => {
      if (line.startsWith("@@")) {
        const hunk = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
        oldRemaining = hunk ? Number(hunk[2] ?? 1) : 0; newRemaining = hunk ? Number(hunk[4] ?? 1) : 0;
        oldLine = hunk ? Number(hunk[1]) : 1; newLine = hunk ? Number(hunk[3]) : 1; inHunk = true;
        return { kind: "hunk", text: line };
      }
      if (line.startsWith("\\") && line.includes("No newline at end of file")) return { kind: "no_newline", text: line };
      if (inHunk && line.startsWith("+")) { const typed = { kind: "add", oldLine: null, newLine: newLine++, text: line.slice(1) }; newRemaining -= 1; if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false; return typed; }
      if (inHunk && line.startsWith("-")) { const typed = { kind: "del", oldLine: oldLine++, newLine: null, text: line.slice(1) }; oldRemaining -= 1; if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false; return typed; }
      if (inHunk && line.startsWith(" ")) { const typed = { kind: "context", oldLine: oldLine++, newLine: newLine++, text: line.slice(1) }; oldRemaining -= 1; newRemaining -= 1; if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false; return typed; }
      if (!inHunk && (/^---\s/.test(line) || /^\+\+\+\s/.test(line))) return { kind: "meta", text: line };
      return { kind: inHunk ? "context" : "meta", oldLine: null, newLine: null, text: line };
    });
    return { ...section, typedLines, additions: typedLines.filter((line) => line.kind === "add").length, deletions: typedLines.filter((line) => line.kind === "del").length };
  });
}

function lineClass(line) {
  if (line.startsWith("@@")) return "diff-line diff-line--hunk";
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "diff-line diff-line--meta";
  if (line.startsWith("+")) return "diff-line diff-line--addition";
  if (line.startsWith("-")) return "diff-line diff-line--deletion";
  if (line.startsWith("\\")) return "diff-line diff-line--meta";
  return "diff-line";
}

function hunkStart(header) {
  const match = header.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
  return match ? { old: Number(match[1]), next: Number(match[3]) } : { old: 1, next: 1 };
}

function parseSplitRows(lines) {
  const rows = [];
  let oldLine = 1;
  let newLine = 1;
  let removed = [];
  let added = [];
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  const flushChanges = () => {
    const count = Math.max(removed.length, added.length);
    for (let index = 0; index < count; index += 1) {
      rows.push({
        type: "change",
        old: removed[index] || null,
        next: added[index] || null,
      });
    }
    removed = [];
    added = [];
  };

  lines.forEach((line) => {
    if (typeof line === "object") {
      if (line.kind === "hunk") { flushChanges(); oldLine = line.oldLine || oldLine; newLine = line.newLine || newLine; rows.push({ type: "hunk", text: line.text }); return; }
      if (line.kind === "no_newline") { flushChanges(); rows.push({ type: "no_newline", text: line.text }); return; }
      if (line.kind === "meta") { flushChanges(); if (line.text) rows.push({ type: "meta", text: line.text }); return; }
      if (line.kind === "del") { removed.push({ line: line.oldLine, text: line.text }); return; }
      if (line.kind === "add") { added.push({ line: line.newLine, text: line.text }); return; }
      flushChanges();
      rows.push({ type: "context", old: { line: line.oldLine, text: line.text }, next: { line: line.newLine, text: line.text } });
      return;
    }
    if (line.startsWith("@@")) {
      flushChanges();
      ({ old: oldLine, next: newLine } = hunkStart(line));
      const hunk = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
      oldRemaining = hunk ? Number(hunk[2] ?? 1) : 0;
      newRemaining = hunk ? Number(hunk[4] ?? 1) : 0;
      inHunk = true;
      rows.push({ type: "hunk", text: line });
      return;
    }
    if (!inHunk) {
      if (line) rows.push({ type: "meta", text: line });
      return;
    }
    if (line.startsWith("-")) {
      removed.push({ line: oldLine, text: line.slice(1) });
      oldLine += 1;
      oldRemaining -= 1;
      if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
      return;
    }
    if (line.startsWith("+")) {
      added.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
      newRemaining -= 1;
      if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
      return;
    }

    flushChanges();
    if (line.startsWith(" ")) {
      rows.push({
        type: "context",
        old: { line: oldLine, text: line.slice(1) },
        next: { line: newLine, text: line.slice(1) },
      });
      oldLine += 1;
      newLine += 1;
      oldRemaining -= 1;
      newRemaining -= 1;
    } else if (line) {
      rows.push({ type: "meta", text: line });
    }
    if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
  });
  flushChanges();
  return rows;
}

function SplitCell({ value, tone }) {
  return (
    <div className={`diff-split-cell${tone ? ` diff-split-cell--${tone}` : ""}`}>
      <span className="diff-line-number" aria-hidden="true">{value?.line ?? ""}</span>
      <span className="diff-line-content">{value ? value.text || " " : ""}</span>
    </div>
  );
}

function UnifiedDiffView({ patchText = "", changedFiles = [], additions = 0, deletions = 0, selectedPath: controlledSelectedPath, onSelectPath }) {
  const [internalSelectedPath, setInternalSelectedPath] = useState("");
  const [viewMode, setViewMode] = useState("unified");
  const isSelectionControlled = controlledSelectedPath !== undefined;
  const selectedPath = isSelectionControlled ? controlledSelectedPath : internalSelectedPath;
  const selectPath = (path) => {
    if (!isSelectionControlled) setInternalSelectedPath(path);
    onSelectPath?.(path);
  };
  const sections = useMemo(() => parsePatchSections(patchText), [patchText]);
  const files = useMemo(() => {
    const paths = [...new Set([
      ...sections.map((section) => section.path),
      ...(Array.isArray(changedFiles) ? changedFiles : []),
    ])];
    return paths.map((path) => {
      const section = sections.find((item) => item.path === path);
      return {
        path,
        additions: section?.additions ?? (paths.length === 1 ? Number(additions) || 0 : 0),
        deletions: section?.deletions ?? (paths.length === 1 ? Number(deletions) || 0 : 0),
      };
    });
  }, [sections, changedFiles, additions, deletions]);
  useEffect(() => {
    if (selectedPath && !files.some((file) => file.path === selectedPath)) selectPath("");
  }, [files, selectedPath]);
  const visibleSections = sections.filter((section) => !selectedPath || section.path === selectedPath);
  const selectedMissingSection = Boolean(selectedPath && sections.length && !visibleSections.length);
  const hasVisibleChanges = sections.length > 0 && sections.some((section) => section.lines.length > 0);
  const totalAdditions = sections.length > 0 ? sections.reduce((sum, section) => sum + section.additions, 0) : Number(additions) || 0;
  const totalDeletions = sections.length > 0 ? sections.reduce((sum, section) => sum + section.deletions, 0) : Number(deletions) || 0;

  return (
    <section className="diff-view" aria-label="代码差异">
      {!hasVisibleChanges ? <p className="diff-empty">暂无代码变更</p> : <>
      <div className="diff-toolbar">
        <div className="diff-file-filters" role="group" aria-label="文件筛选">
          {files.length > 0 && (
            <button
              type="button"
              className={!selectedPath ? "diff-filter active" : "diff-filter"}
              aria-label="全部文件"
              aria-pressed={!selectedPath}
              onClick={() => selectPath("")}
            >
              全部文件
            </button>
          )}
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              className={selectedPath === file.path ? "diff-filter active" : "diff-filter"}
              aria-label={file.path}
              aria-pressed={selectedPath === file.path}
              onClick={() => selectPath(file.path)}
              title={file.path}
            >
              <span>{file.path}</span>
              <b className="diff-addition-count">+{file.additions}</b>
              <b className="diff-deletion-count">−{file.deletions}</b>
            </button>
          ))}
        </div>
        <div className="diff-header-actions">
          <div className="diff-view-toggle" role="tablist" aria-label="差异视图">
            {[["unified", "统一"], ["split", "双栏"]].map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-label={value === "unified" ? "统一视图" : "双栏视图"}
                aria-selected={viewMode === value}
                className={viewMode === value ? "diff-view-option active" : "diff-view-option"}
                onClick={() => setViewMode(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {files.length > 1 && <div className="diff-file-navigation" aria-label="变更文件导航">
            <button type="button" onClick={() => {
              const index = files.findIndex((file) => file.path === selectedPath);
              selectPath(files[Math.max(0, index <= 0 ? 0 : index - 1)]?.path || files[0].path);
            }} disabled={Boolean(selectedPath) && files.findIndex((file) => file.path === selectedPath) <= 0}><ChevronLeftIcon size={15} />上一个</button>
            <button type="button" onClick={() => {
              const index = files.findIndex((file) => file.path === selectedPath);
              selectPath(files[Math.min(files.length - 1, index < 0 ? 0 : index + 1)]?.path || files[0].path);
            }} disabled={Boolean(selectedPath) && files.findIndex((file) => file.path === selectedPath) >= files.length - 1}><ChevronRightIcon size={15} />下一个</button>
          </div>}
          <div className="diff-total" aria-label={`${totalAdditions} additions and ${totalDeletions} deletions`}>
            <strong>+{totalAdditions}</strong>
            <span>/</span>
            <strong>−{totalDeletions}</strong>
          </div>
        </div>
      </div>

      {selectedMissingSection ? <div className="diff-empty diff-empty--selected">
        <p>此文件暂无可显示的差异内容。</p>
        <button type="button" onClick={() => selectPath("")}>查看全部文件</button>
        {files.filter((file) => sections.some((section) => section.path === file.path)).map((file) => <button key={file.path} type="button" onClick={() => selectPath(file.path)}>查看 {file.path}</button>)}
      </div> : (
        <div className="diff-sections">
          {visibleSections.map((section) => (
            <section className="diff-file" key={section.path} aria-label={`文件差异：${section.path}`}>
              <h4>{section.path}</h4>
              {viewMode === "unified" ? (
                <pre className="diff-code">
                      {section.typedLines.map((line, index) => (
                    <span className={`diff-line diff-line--${({ add: "addition", del: "deletion", no_newline: "meta" })[line.kind] || line.kind}`} key={`${section.path}-${index}`}>
                      <span className="diff-line-number" aria-hidden="true">{index + 1}</span>
                      <span className="diff-line-content">{line.kind === "add" ? `+${line.text}` : line.kind === "del" ? `-${line.text}` : line.text || " "}</span>
                    </span>
                  ))}
                </pre>
              ) : (
                <div className="diff-split-scroll" role="table" aria-label={`Split diff for ${section.path}`}>
                  <div className="diff-split-table">
                    <div className="diff-split-head" role="row">
                      <div role="columnheader">旧版本</div>
                      <div role="columnheader">新版本</div>
                    </div>
                    {parseSplitRows(section.typedLines).map((row, index) => {
                      if (row.type === "hunk" || row.type === "meta" || row.type === "no_newline") {
                        return <div className={`diff-split-full diff-split-full--${row.type}`} role="row" key={`${index}-${row.type}`}><span role="cell">{row.text}</span></div>;
                      }
                      return (
                        <div className={`diff-split-row${row.type === "context" ? " diff-split-row--context" : ""}`} role="row" key={`${index}-${row.type}`}>
                          <div role="cell"><SplitCell value={row.old} tone={row.old && row.type === "change" ? "deletion" : "context"} /></div>
                          <div role="cell"><SplitCell value={row.next} tone={row.next && row.type === "change" ? "addition" : "context"} /></div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          ))}
        </div>
      )}
      </>}
    </section>
  );
}

export { UnifiedDiffView, decodeGitDiffPath, parsePatchSections, parseSplitRows };
