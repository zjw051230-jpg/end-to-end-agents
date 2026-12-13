import React, { useMemo, useState } from "react";

function parsePatchSections(patchText) {
  const sections = [];
  let current = null;

  String(patchText || "").split("\n").forEach((line) => {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      current = { path: header[2], lines: [] };
      sections.push(current);
      return;
    }
    if (!current && line) {
      current = { path: "Patch", lines: [] };
      sections.push(current);
    }
    if (current) current.lines.push(line);
  });

  return sections.map((section) => {
    const additions = section.lines.filter((line) => line.startsWith("+") && !line.startsWith("+++" )).length;
    const deletions = section.lines.filter((line) => line.startsWith("-") && !line.startsWith("---" )).length;
    return { ...section, additions, deletions };
  });
}

function lineClass(line) {
  if (line.startsWith("@@")) return "diff-line diff-line--hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return "diff-line diff-line--addition";
  if (line.startsWith("-") && !line.startsWith("---")) return "diff-line diff-line--deletion";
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
    if (line.startsWith("@@")) {
      flushChanges();
      ({ old: oldLine, next: newLine } = hunkStart(line));
      rows.push({ type: "hunk", text: line });
      return;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      removed.push({ line: oldLine, text: line.slice(1) });
      oldLine += 1;
      return;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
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
    } else if (line) {
      rows.push({ type: "meta", text: line });
    }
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

function UnifiedDiffView({ patchText = "", changedFiles = [], additions = 0, deletions = 0 }) {
  const [selectedPath, setSelectedPath] = useState("");
  const [viewMode, setViewMode] = useState("unified");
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
  const visibleSections = sections.filter((section) => !selectedPath || section.path === selectedPath);

  return (
    <section className="diff-view" aria-label={viewMode === "unified" ? "Unified diff" : "Split diff"}>
      <div className="diff-toolbar">
        <div className="diff-file-filters" role="group" aria-label="Changed file filters">
          {files.length > 0 && (
            <button
              type="button"
              className={!selectedPath ? "diff-filter active" : "diff-filter"}
              aria-pressed={!selectedPath}
              onClick={() => setSelectedPath("")}
            >
              All files
            </button>
          )}
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              className={selectedPath === file.path ? "diff-filter active" : "diff-filter"}
              aria-pressed={selectedPath === file.path}
              onClick={() => setSelectedPath(file.path)}
              title={file.path}
            >
              <span>{file.path}</span>
              <b className="diff-addition-count">+{file.additions}</b>
              <b className="diff-deletion-count">−{file.deletions}</b>
            </button>
          ))}
        </div>
        <div className="diff-header-actions">
          <div className="diff-view-toggle" role="tablist" aria-label="Diff view">
            {[["unified", "Unified"], ["split", "Split"]].map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={viewMode === value}
                className={viewMode === value ? "diff-view-option active" : "diff-view-option"}
                onClick={() => setViewMode(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="diff-total" aria-label={`${additions} additions and ${deletions} deletions`}>
            <strong>+{Number(additions) || 0}</strong>
            <span>/</span>
            <strong>−{Number(deletions) || 0}</strong>
          </div>
        </div>
      </div>

      {visibleSections.length === 0 || visibleSections.every((section) => section.lines.length === 0) ? (
        <p className="diff-empty">No changes are available yet.</p>
      ) : (
        <div className="diff-sections">
          {visibleSections.map((section) => (
            <section className="diff-file" key={section.path} aria-label={`Diff for ${section.path}`}>
              <h4>{section.path}</h4>
              {viewMode === "unified" ? (
                <pre className="diff-code">
                  {section.lines.map((line, index) => (
                    <span className={lineClass(line)} key={`${section.path}-${index}`}>
                      <span className="diff-line-number" aria-hidden="true">{index + 1}</span>
                      <span className="diff-line-content">{line || " "}</span>
                    </span>
                  ))}
                </pre>
              ) : (
                <div className="diff-split-scroll" role="table" aria-label={`Split diff for ${section.path}`}>
                  <div className="diff-split-table">
                    <div className="diff-split-head" role="row">
                      <div role="columnheader">Old</div>
                      <div role="columnheader">New</div>
                    </div>
                    {parseSplitRows(section.lines).map((row, index) => {
                      if (row.type === "hunk" || row.type === "meta") {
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
    </section>
  );
}

export { UnifiedDiffView, parsePatchSections, parseSplitRows };
